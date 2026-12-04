import {afterEach, beforeEach, describe, expect, it, jest} from '@jest/globals'
import {mkdir, mkdtemp, rm, writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'

const state = new Map<string, string>()
const warning = jest.fn()
const restoreCache = jest.fn()
const saveCache = jest.fn()
let scope: string

jest.unstable_mockModule('@actions/core', () => ({
    getInput: (name: string) => (name === 'aws-s3-cache-key-scope' ? scope : ''),
    getState: (name: string) => state.get(name) || '',
    saveState: (name: string, value: string) => state.set(name, value),
    info: jest.fn(),
    warning
}))

jest.unstable_mockModule('@actions/glob', () => ({hashFiles: jest.fn()}))
jest.unstable_mockModule('@actions/cache', () => ({isFeatureAvailable: jest.fn()}))

jest.unstable_mockModule('../../src/cache-backend', () => ({
    getInputS3BucketName: () => 'test-bucket',
    needsNativeS3Migration: () => false,
    logCacheOperation: jest.fn(),
    restoreCache,
    saveCache
}))

const {BasicCacheService} = await import('../../src/cache-service-basic')
const options = {
    disabled: false,
    readOnly: false,
    writeOnly: false,
    overwriteExisting: false,
    strictMatch: false,
    cleanup: 'never',
    includes: [],
    excludes: []
}

describe('S3 cache keys scoped to the Gradle wrapper', () => {
    let workspace: string
    let wrapperDir: string

    beforeEach(async () => {
        jest.clearAllMocks()
        state.clear()
        scope = 'wrapper'
        workspace = await mkdtemp(join(tmpdir(), 'gradle-wrapper-cache-key-'))
        wrapperDir = join(workspace, 'gradle', 'wrapper')
        await mkdir(wrapperDir, {recursive: true})
        jest.replaceProperty(process, 'env', {
            ...process.env,
            GITHUB_WORKSPACE: workspace,
            GRADLE_BUILD_ACTION_CACHE_KEY_PREFIX: 'workers/',
            GRADLE_BUILD_ACTION_CACHE_KEY_ENVIRONMENT: 'Linux-X64',
            GRADLE_BUILD_ACTION_CACHE_KEY_JOB: 'build',
            GRADLE_BUILD_ACTION_CACHE_KEY_JOB_INSTANCE: 'matrix',
            GRADLE_BUILD_ACTION_CACHE_KEY_JOB_EXECUTION: 'commit'
        })
    })

    afterEach(async () => {
        jest.restoreAllMocks()
        await rm(workspace, {recursive: true, force: true})
    })

    it.each([
        ['gradle-9.9.3-bin', '9.9.3'],
        ['gradle-9.9.3-all', '9.9.3'],
        ['gradle-9.9.4-rc-1-bin', '9.9.4-rc-1'],
        ['gradle-9.9.4-rc-1-all', '9.9.4-rc-1']
    ])('uses %s in the exact key, all fallback keys and the save key', async (distribution, version) => {
        await writeFile(
            join(wrapperDir, 'gradle-wrapper.properties'),
            'distributionUrl=https\\://services.gradle.org/distributions/' + distribution + '.zip\r\n'
        )
        const gradleUserHome = join(workspace, '.gradle')
        const paths = [join(gradleUserHome, 'caches'), join(gradleUserHome, 'wrapper')]
        const environmentKey = 'workers/gradle-home-wrapper-' + version + '-v1|Linux-X64'
        const jobKey = environmentKey + '|build'
        const jobInstanceKey = jobKey + '[matrix]'
        const key = jobInstanceKey + '-commit'
        const service = new BasicCacheService()

        await service.restore(gradleUserHome, options)
        await service.save(gradleUserHome, [], options)

        expect(restoreCache).toHaveBeenCalledWith(paths, key, [jobInstanceKey, jobKey, environmentKey])
        expect(saveCache).toHaveBeenCalledWith(paths, key)
    })

    it.each(['missing', 'invalid'])('uses the existing key when the wrapper is %s', async wrapper => {
        if (wrapper === 'invalid') {
            await writeFile(join(wrapperDir, 'gradle-wrapper.properties'), 'distributionUrl=invalid\n')
        }
        const paths = [join(workspace, 'caches'), join(workspace, 'wrapper')]
        const environmentKey = 'workers/gradle-home-v1|Linux-X64'
        const jobKey = environmentKey + '|build'
        const jobInstanceKey = jobKey + '[matrix]'
        const key = jobInstanceKey + '-commit'

        await new BasicCacheService().restore(workspace, options)
        await new BasicCacheService().save(workspace, [], options)

        expect(warning).toHaveBeenCalledWith(expect.stringContaining('using the unscoped S3 cache key'))
        expect(restoreCache).toHaveBeenCalledWith(paths, key, [jobInstanceKey, jobKey, environmentKey])
        expect(saveCache).toHaveBeenCalledWith(paths, key)
    })

    it('fails for an invalid scope and skips the post-action save', async () => {
        scope = 'wraper'
        const service = new BasicCacheService()

        await expect(service.restore(workspace, options)).rejects.toThrow(
            "Invalid aws-s3-cache-key-scope 'wraper'. Expected 'wrapper' or an empty value."
        )
        expect(restoreCache).not.toHaveBeenCalled()
        expect(state.has('BASIC_CACHE_PRIMARY_KEY')).toBe(false)
        expect(state.has('BASIC_CACHE_RESTORED_KEY')).toBe(false)
        const report = await new BasicCacheService().save(workspace, [], options)
        expect(saveCache).not.toHaveBeenCalled()
        expect(report.entries[0].savedOutcome).toBe('(Entry not saved: entry with key already exists)')
    })

    it('keeps the existing key when no scope is selected', async () => {
        scope = ''
        await new BasicCacheService().restore(workspace, options)

        expect(restoreCache).toHaveBeenCalledWith(
            expect.any(Array),
            'workers/gradle-home-v1|Linux-X64|build[matrix]-commit',
            [
                'workers/gradle-home-v1|Linux-X64|build[matrix]',
                'workers/gradle-home-v1|Linux-X64|build',
                'workers/gradle-home-v1|Linux-X64'
            ]
        )
    })
})
