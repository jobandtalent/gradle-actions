import * as core from '@actions/core'
import * as glob from '@actions/glob'
import {readFile} from 'node:fs/promises'
import * as path from 'path'

import {BuildResult} from './build-results'
import {CacheEntryReport, CacheOptions, CacheReport, CacheService} from './cache-service'
import {CacheKey, generateCacheKey} from './cache-key'
import {getWorkspaceDirectory} from './configuration'
import {getInputS3BucketName, logCacheOperation, restoreCache, saveCache, needsNativeS3Migration} from './cache-backend'

const ENTRY_NAME = 'Gradle User Home'

const PRIMARY_KEY_STATE = 'BASIC_CACHE_PRIMARY_KEY'
const RESTORED_KEY_STATE = 'BASIC_CACHE_RESTORED_KEY'
const CACHE_KEY_PREFIX = 'setup-java'
const CACHE_KEY_PREFIX_VAR = 'GRADLE_BUILD_ACTION_CACHE_KEY_PREFIX'

enum S3CacheKeyScope {
    Wrapper = 'wrapper'
}

const GRADLE_BUILD_FILE_PATTERNS = [
    '**/*.gradle*',
    '**/gradle-wrapper.properties',
    'buildSrc/**/Versions.kt',
    'buildSrc/**/Dependencies.kt',
    'gradle/*.versions.toml',
    '**/versions.properties'
]

export class BasicCacheService implements CacheService {
    async restore(gradleUserHome: string, cacheOptions: CacheOptions): Promise<void> {
        const cachePaths = getCachePaths(gradleUserHome)
        const cacheKey = await computeCacheKey(cacheOptions)
        if (!cacheKey) return

        const primaryKey = cacheKey.key
        core.saveState(PRIMARY_KEY_STATE, primaryKey)

        if (cacheOptions.writeOnly) {
            core.info('Basic caching is write-only: skipping restore to start with fresh state.')
            return
        }

        // The basic GitHub backend uses no restore keys to start with a clear cache after dependency
        // updates. The S3 backend keeps the fork's legacy restore-key behavior for compatibility.
        try {
            logCacheOperation('restore', cachePaths, primaryKey, cacheKey.restoreKeys)
            const restoredKey = await restoreCache(cachePaths, primaryKey, cacheKey.restoreKeys)
            if (restoredKey) {
                core.saveState(RESTORED_KEY_STATE, restoredKey)
                core.info(`Basic caching restored from cache key: ${restoredKey}`)
            } else {
                core.info('Basic caching did not find an entry to restore. Will start with empty state.')
            }
        } catch (error) {
            core.warning(`Basic caching failed to restore from cache: ${error}`)
        }
    }

    async save(gradleUserHome: string, buildResults: BuildResult[], cacheOptions: CacheOptions): Promise<CacheReport> {
        const primaryKey = core.getState(PRIMARY_KEY_STATE)
        if (!primaryKey && getInputS3BucketName() && core.getInput('aws-s3-cache-key-scope')) {
            return {status: 'disabled', entries: []}
        }

        const restoredKey = core.getState(RESTORED_KEY_STATE)
        const status = cacheOptions.writeOnly ? 'write-only' : 'enabled'
        const restoredOutcome = cacheOptions.writeOnly
            ? '(Entry not restored: cache is write-only)'
            : restoredKey
              ? '(Entry restored: exact match found)'
              : '(Entry not restored: no match found)'

        if (cacheOptions.writeOnly && buildResults.some(result => result.buildFailed)) {
            core.info('Basic caching will not publish a write-only seed after a failed Gradle build.')
            return {
                status,
                entries: [
                    entryReport({
                        primaryKey,
                        restoredOutcome: '(Entry not restored: cache is write-only)',
                        savedOutcome: '(Entry not saved: Gradle build failed)'
                    })
                ]
            }
        }

        if (cacheOptions.readOnly) {
            return {
                status: 'read-only',
                entries: [
                    entryReport({
                        primaryKey,
                        restoredKey,
                        restoredOutcome,
                        savedOutcome: '(Entry not saved: cache is read-only)'
                    })
                ]
            }
        }

        if (restoredKey === primaryKey && !needsNativeS3Migration(primaryKey)) {
            core.info(`Basic caching restored entry with key \`${primaryKey}\`. Save was skipped.`)
            return {
                status,
                entries: [
                    entryReport({
                        primaryKey,
                        restoredKey,
                        restoredOutcome: '(Entry restored: exact match found)',
                        savedOutcome: '(Entry not saved: entry with key already exists)'
                    })
                ]
            }
        }

        const cachePaths = getCachePaths(gradleUserHome)

        try {
            logCacheOperation('save', cachePaths, primaryKey)
            // A cacheId of -1 means the save failed: `saveCache` reports the underlying cause and returns
            // normally, rather than throwing. Warn and continue: caching failures should not fail the build.
            const cacheId = await saveCache(cachePaths, primaryKey)
            if (cacheId === -1 || cacheId === false) {
                core.warning(
                    `Basic caching failed to save entry with key \`${primaryKey}\`. See preceding log output for the cause.`
                )
                return {
                    status,
                    entries: [
                        entryReport({
                            primaryKey,
                            restoredKey,
                            restoredOutcome,
                            savedOutcome: '(Entry not saved: save failed)'
                        })
                    ]
                }
            }

            core.info(`Basic caching saved entry with key: ${primaryKey}`)
            return {
                status,
                entries: [
                    entryReport({
                        primaryKey,
                        restoredKey,
                        savedKey: primaryKey,
                        restoredOutcome,
                        savedOutcome: '(Entry saved)'
                    })
                ]
            }
        } catch (error) {
            core.warning(`Basic caching failed to save entry with key \`${primaryKey}\`: ${error}`)
            return {
                status,
                entries: [
                    entryReport({
                        primaryKey,
                        restoredKey,
                        restoredOutcome,
                        savedOutcome: `(Entry not saved: ${error})`
                    })
                ]
            }
        }
    }
}

function entryReport(opts: {
    primaryKey: string
    restoredKey?: string
    savedKey?: string
    restoredOutcome: string
    savedOutcome: string
}): CacheEntryReport {
    return {
        entryName: ENTRY_NAME,
        requestedKey: opts.primaryKey || undefined,
        restoredKey: opts.restoredKey || undefined,
        restoredOutcome: opts.restoredOutcome,
        savedKey: opts.savedKey || undefined,
        savedOutcome: opts.savedOutcome
    }
}

function getCachePaths(gradleUserHome: string): string[] {
    return [path.join(gradleUserHome, 'caches'), path.join(gradleUserHome, 'wrapper')]
}

async function computeCacheKey(cacheOptions: CacheOptions): Promise<CacheKey | undefined> {
    if (getInputS3BucketName()) {
        const config = {isCacheStrictMatch: () => cacheOptions.strictMatch}
        const scope = core.getInput('aws-s3-cache-key-scope')
        if (!scope) return generateCacheKey('home', config)
        if (scope !== S3CacheKeyScope.Wrapper) {
            const allowedValues = Object.values(S3CacheKeyScope)
                .map(value => "'" + value + "'")
                .join(', ')
            throw new Error(
                "Invalid aws-s3-cache-key-scope '" + scope + "'. Expected " + allowedValues + ' or an empty value.'
            )
        }

        const distribution = await getGradleWrapperDistribution()
        if (!distribution) return undefined

        return generateCacheKey(`home-wrapper-${distribution}`, config)
    }

    const fileHash = await glob.hashFiles(GRADLE_BUILD_FILE_PATTERNS.join('\n'))
    if (!fileHash) {
        throw new Error(
            `No file in ${process.cwd()} matched to [${GRADLE_BUILD_FILE_PATTERNS}], make sure you have checked out the target repository`
        )
    }
    const prefix = process.env[CACHE_KEY_PREFIX_VAR] || ''
    return new CacheKey(
        `${prefix}${CACHE_KEY_PREFIX}-${process.env['RUNNER_OS']}-${process.arch}-gradle-${fileHash}`,
        []
    )
}

async function getGradleWrapperDistribution(): Promise<string | undefined> {
    const propertiesPath = path.join(getWorkspaceDirectory(), 'gradle', 'wrapper', 'gradle-wrapper.properties')
    const properties = await readFile(propertiesPath, 'utf8').catch(() => '')

    const distributionUrls = [...properties.matchAll(/^[ \t]*distributionUrl[ \t]*[=:][ \t]*([^\r\n]+)$/gm)]
    if (distributionUrls.length === 1) {
        const distributionUrl = distributionUrls[0][1].trim()
        const [urlWithoutQueryOrFragment] = distributionUrl.split(/[?#]/, 1)

        const distributionFilename = /\/(gradle-\d+(?:\.\d+)+(?:-[a-zA-Z0-9][a-zA-Z0-9.-]*)?-(?:bin|all))\.zip$/
        const match = distributionFilename.exec(urlWithoutQueryOrFragment)
        if (match) return match[1]
    }

    core.warning(
        'Skipping S3 caching: could not read a Gradle Wrapper distribution from gradle/wrapper/gradle-wrapper.properties.'
    )
    return undefined
}
