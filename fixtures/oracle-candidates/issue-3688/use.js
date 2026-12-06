// use.js
'use strict'
const Router = require('./router')
const FindMyWay = require('./router')
const Other = require('./klass')

function sameNameNew () {
  const r = new Router()
  r.on('GET', '/a')
}

function aliasNew () {
  const r = new FindMyWay()
  r.on('GET', '/b')
}

function aliasCall () {
  const r = FindMyWay()
  r.on('GET', '/c')
}

function aliasClassNew () {
  const k = new Other()
  k.on('GET', '/d')
}
