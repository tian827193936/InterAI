// Build deterministic directory/component identities for the WiX per-user package.
// Each directory has its own HKCU key path. Removal only affects installed files.
import { createHash } from 'node:crypto'
import { readdirSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

const [source, xml] = process.argv.slice(2)
const digest = path => createHash('sha256').update('InterAI/desktop/' + path.toLowerCase()).digest('hex')
const escape = s => s.replaceAll('&', '&amp;').replaceAll('"', '&quot;').replaceAll('<', '&lt;')
const components = []

function directory(path) {
  const h = digest(path).slice(0, 32)
  const guid = [h.slice(0,8), h.slice(8,12), '4'+h.slice(13,16), 'a'+h.slice(17,20), h.slice(20)].join('-')
  const component = 'C' + h
  components.push('<ComponentRef Id="' + component + '"/>')
  const entries = [
    '<Component Id="' + component + '" Guid="' + guid + '">',
    '<RegistryValue Root="HKCU" Key="Software\\InterAI\\Desktop\\Components" Name="' + component + '" Type="integer" Value="1" KeyPath="yes"/>',
    '<RemoveFolder Id="R' + h + '" On="uninstall"/>'
  ]
  const folders = []
  for (const item of readdirSync(join(source, path), { withFileTypes: true })) {
    const file = join(path, item.name)
    const name = escape(item.name)
    const id = digest(file).slice(0,32)
    if (item.isDirectory()) {
      folders.push('<Directory Id="D' + id + '" Name="' + name + '">' + directory(file) + '</Directory>')
    } else if (item.isFile()) {
      if (/\.(?:jks|pfx|pem|key|dpapi|apk|keystore|log)$/i.test(name) || name === 'computers.json') throw Error(file)
      const fileId = file === 'InterAI.exe' ? 'DesktopExe' : 'F' + id
      entries.push('<File Id="' + fileId + '" Name="' + name + '" Source="' + escape(resolve(source, file)) + '"/>')
    } else throw Error('Unexpected entry: ' + file)
  }
  return [...entries, '</Component>', ...folders].join('\n')
}
const files = directory('')
writeFileSync(xml, '<?xml version="1.0" encoding="UTF-8"?>\n<Wix xmlns="http://schemas.microsoft.com/wix/2006/wi">' +
  '<Fragment><DirectoryRef Id="INSTALLDIR">' + files + '</DirectoryRef></Fragment>\n' +
  '<Fragment><ComponentGroup Id="Payload">' + components.join('\n') + '</ComponentGroup></Fragment></Wix>\n')
