-- Stage 7.2, project-local read-only identity bridge.
local LrApplication = import 'LrApplication'
local LrTasks = import 'LrTasks'
local LrDate = import 'LrDate'
local LrPathUtils = import 'LrPathUtils'
local LrFileUtils = import 'LrFileUtils'
local log = import 'LrLogger'
local logger = log('AIReferenceIdentity')
logger:enable('logfile')
local root = LrPathUtils.parent(LrPathUtils.parent(_PLUGIN.path))
local mailbox = LrPathUtils.child(LrPathUtils.child(root, '.runtime'), 'stage7-identity-v2')
local function epoch() return math.floor(LrDate.timeToPosixDate(LrDate.currentTime())) end
local function location(name) return LrPathUtils.child(mailbox, name) end
local function quote(v)
    return '"' .. v:gsub('[%z\1-\31\\"]', function(c)
        return ({['"']='\\"',['\\']='\\\\'})[c] or string.format('\\u%04x', c:byte())
    end) .. '"'
end
local function json(t)
    local out = {}
    for k,v in pairs(t) do
        out[#out+1] = quote(k)..':'..(type(v)=='string' and quote(v) or tostring(v))
    end
    return '{'..table.concat(out, ',')..'}'
end
local function response(requestId, issued, copyId, masterId)
    local catalog = LrApplication.activeCatalog()
    local copy, master = catalog:getPhotoByLocalId(copyId), catalog:getPhotoByLocalId(masterId)
    assert(copy and master and copy:getRawMetadata('isVirtualCopy') == true
        and not master:getRawMetadata('isVirtualCopy')
        and copy:getRawMetadata('masterPhoto') == master, 'PHOTO_RELATION')
    local copyUuid, masterUuid = copy:getRawMetadata('uuid'), master:getRawMetadata('uuid')
    assert(type(copyUuid)=='string' and type(masterUuid)=='string' and copyUuid~=masterUuid, 'PHOTO_UUID')
    local copyPV, masterPV = copy:getDevelopSettings().ProcessVersion, master:getDevelopSettings().ProcessVersion
    assert(copyPV and masterPV, 'PROCESS_VERSION')
    return { protocol=2, ok=true, request_id=requestId, issued_at=issued, responded_at=epoch(),
        catalog_path=catalog:getPath(), lightroom_version=LrApplication.versionString(),
        copy_id=copyId, master_id=masterId, copy_uuid=copyUuid, master_uuid=masterUuid,
        source_path=copy:getRawMetadata('path'), master_source_path=master:getRawMetadata('path'),
        copy_is_virtual=true, master_is_virtual=false, copy_process_version=tostring(copyPV),
        master_process_version=tostring(masterPV) }
end
local function handle(file)
    local key = LrPathUtils.leafName(file):match('^([0-9a-f]+)%.req$')
    if not key or #key~=32 or LrFileUtils.exists(location(key..'.json')) then return end
    local size=LrFileUtils.fileAttributes(file).fileSize
    if type(size)~='number' or size>100 then return end
    local readable,line=LrTasks.pcall(LrFileUtils.readFile,file)
    if not readable or type(line)~='string' then return end
    local issued, copyId, masterId = line:match('^2 (%d+) ([1-9]%d*) ([1-9]%d*)\n$')
    if not issued or #issued~=10 or #copyId>13 or #masterId>13 then return end
    issued, copyId, masterId = tonumber(issued), tonumber(copyId), tonumber(masterId)
    local age=epoch()-issued
    if age< -2 or age>12 or copyId==masterId then return end
    local ok,data = LrTasks.pcall(response,key,issued,copyId,masterId)
    if not ok then
        local code=tostring(data):match('(PHOTO_RELATION)') or tostring(data):match('(PHOTO_UUID)')
            or tostring(data):match('(PROCESS_VERSION)') or 'SDK_ERROR'
        data={protocol=2,ok=false,request_id=key,issued_at=issued,responded_at=epoch(),code=code}
    end
    if not LrFileUtils.exists(file) then return end
    local temp=location(key..'.reply.tmp')
    local output=assert(io.open(temp,'wb'),'RESPONSE_OPEN')
    local written=output:write(json(data))
    local closed=output:close()
    assert(written and closed,'RESPONSE_WRITE')
    local moved = LrFileUtils.move(temp, location(key..'.json'))
    assert(moved,'RESPONSE_RENAME')
    logger:info(key..' '..(data.ok and 'OK' or data.code))
end
local runToken = {}
_G.AIReferenceIdentityV2 = runToken
LrTasks.startAsyncTask(function()
    logger:info('protocol 2 started')
    local previousError
    while _G.AIReferenceIdentityV2==runToken do
        local ok,err=LrTasks.pcall(function()
            if LrFileUtils.exists(mailbox)=='directory' then
                for file in LrFileUtils.files(mailbox) do
                    if _G.AIReferenceIdentityV2==runToken then handle(file) end
                end
            end
        end)
        if not ok then
            local code=tostring(err):match('(RESPONSE_[A-Z]+)') or 'MAILBOX_ERROR'
            if code~=previousError then logger:error(code);previousError=code end
        else previousError=nil end
        LrTasks.sleep(0.25)
    end
    logger:info('protocol 2 stopped')
end)
