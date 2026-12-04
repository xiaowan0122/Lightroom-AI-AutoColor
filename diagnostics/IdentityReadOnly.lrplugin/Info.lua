return {
    LrSdkVersion = 8.0,
    LrSdkMinimumVersion = 8.0,
    LrToolkitIdentifier = 'local.lightroom.ai.snapshot.readonly',
    LrPluginName = 'Lightroom AI 只读身份服务',
    LrInitPlugin = 'ReferenceIdentityService.lua',
    LrForceInitPlugin = true,
    LrShutdownPlugin = 'StopReferenceIdentity.lua',
    VERSION = { major = 0, minor = 2, revision = 0 },
}
