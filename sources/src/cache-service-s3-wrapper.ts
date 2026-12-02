import * as core from '@actions/core'
import {readFile} from 'node:fs/promises'
import * as path from 'path'

import {BasicCacheService} from './cache-service-basic'
import {BuildResult} from './build-results'
import {CacheOptions, CacheReport, CacheService} from './cache-service'
import {generateCacheKey} from './cache-key'
import {getWorkspaceDirectory} from './configuration'

const WRAPPER_CACHE_STATE = 'S3_WRAPPER_CACHE_STATE'

enum S3CacheKeyScope {
    Wrapper = 'wrapper'
}

export class S3WrapperCacheService implements CacheService {
    private cacheName = 'home'
    private readonly basic = new BasicCacheService(async options =>
        generateCacheKey(this.cacheName, {isCacheStrictMatch: () => options.strictMatch})
    )

    async restore(gradleUserHome: string, cacheOptions: CacheOptions): Promise<void> {
        const scope = core.getInput('aws-s3-cache-key-scope')
        if (!scope) {
            await this.basic.restore(gradleUserHome, cacheOptions)
            return
        }

        core.saveState(WRAPPER_CACHE_STATE, 'disabled')
        if (scope !== S3CacheKeyScope.Wrapper) {
            const allowedValues = Object.values(S3CacheKeyScope)
                .map(value => "'" + value + "'")
                .join(', ')
            throw new Error(
                "Invalid aws-s3-cache-key-scope '" + scope + "'. Expected " + allowedValues + ' or an empty value.'
            )
        }

        const version = await getGradleWrapperVersion()
        if (!version) return

        this.cacheName = `home-wrapper-${version}`
        await this.basic.restore(gradleUserHome, cacheOptions)
        core.saveState(WRAPPER_CACHE_STATE, 'enabled')
    }

    async save(gradleUserHome: string, buildResults: BuildResult[], cacheOptions: CacheOptions): Promise<CacheReport> {
        if (core.getInput('aws-s3-cache-key-scope') && core.getState(WRAPPER_CACHE_STATE) !== 'enabled') {
            return {status: 'disabled', entries: []}
        }

        return this.basic.save(gradleUserHome, buildResults, cacheOptions)
    }
}

async function getGradleWrapperVersion(): Promise<string | undefined> {
    const propertiesPath = path.join(getWorkspaceDirectory(), 'gradle', 'wrapper', 'gradle-wrapper.properties')
    const properties = await readFile(propertiesPath, 'utf8').catch(() => '')

    const distributionUrls = [...properties.matchAll(/^[ \t]*distributionUrl[ \t]*[=:][ \t]*([^\r\n]+)$/gm)]
    if (distributionUrls.length === 1) {
        const distributionUrl = distributionUrls[0][1].trim()
        const [urlWithoutQueryOrFragment] = distributionUrl.split(/[?#]/, 1)

        const distributionFilename = /\/gradle-(\d+(?:\.\d+)+(?:-[a-zA-Z0-9][a-zA-Z0-9.-]*)?)-(?:bin|all)\.zip$/
        const match = distributionFilename.exec(urlWithoutQueryOrFragment)
        if (match) return match[1]
    }

    core.warning(
        'Skipping S3 caching: could not read a Gradle Wrapper distribution from gradle/wrapper/gradle-wrapper.properties.'
    )
    return undefined
}
