local Foo = {}
Foo.__index = Foo

local Bar = {}
Bar.__index = Bar

local Decoy = {}
Decoy.__index = Decoy

function Bar.doIt(self: Bar)
	return 1
end

function Decoy.doIt(self)
	return 2
end

export type Bar = typeof(setmetatable({}, Bar))

function Foo.create(): Bar
	return setmetatable({}, Bar)
end

local function run()
	Foo.create():doIt()
end

return run
