-- The default path of a virtual OPC UA server carries the name of the app. Servers that were set up
-- under the old name and never had a path of their own keep their address.
UPDATE `channels` SET `virtual_config` = json_set(`virtual_config`, '$.path', '/UA/FlowCraft')
WHERE `protocol` = 'opcua' AND json_valid(`virtual_config`) AND coalesce(json_extract(`virtual_config`, '$.path'), '') = '';
