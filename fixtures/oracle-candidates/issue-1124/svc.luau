local Logger = {}
Logger.__index = Logger
function Logger.new() return setmetatable({}, Logger) end
function Logger:Log() return 1 end

local Other = {}
Other.__index = Other
function Other.new() return setmetatable({}, Other) end
function Other:Log() return 2 end

local function useLogger()
	local lg = Logger.new()
	return lg:Log()
end

local function useOther()
	local o = Other.new()
	return o:Log()
end

return useLogger, useOther
