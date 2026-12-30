// Import before Hive modules: they snapshot PATH when constructing GitHub adapters.
import { after } from 'node:test'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'hive-offline-gh-'))
const original = process.env.PATH
after(() => {
  if (original === undefined) delete process.env.PATH
  else process.env.PATH = original
  fs.rmSync(bin, { recursive: true, force: true })
})
fs.writeFileSync(path.join(bin, 'gh'), '#!/bin/sh\necho offline >&2\nexit 1\n', { mode: 0o755 })
process.env.PATH = bin + path.delimiter + (original ?? '')
