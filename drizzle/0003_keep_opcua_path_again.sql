-- As in 0002, for servers that were set up while the app was called InFlow.
UPDATE `channels` SET `virtual_config` = json_set(`virtual_config`, '$.path', '/UA/InFlow')
WHERE `protocol` = 'opcua' AND json_valid(`virtual_config`) AND coalesce(json_extract(`virtual_config`, '$.path'), '') = '';
