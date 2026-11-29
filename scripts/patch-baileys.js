const fs=require("fs")
const path=require("path")
const entry=require.resolve("@whiskeysockets/baileys")
const sendFile=path.join(path.dirname(entry),"Socket","messages-send.js")
const recvFile=path.join(path.dirname(entry),"Socket","messages-recv.js")
if(!fs.existsSync(sendFile))throw new Error("Baileys messages-send.js was not found")
if(!fs.existsSync(recvFile))throw new Error("Baileys messages-recv.js was not found")
let source=fs.readFileSync(sendFile,"utf8")
let recvSource=fs.readFileSync(recvFile,"utf8")
const old="const mediaType = getMediaType(message)"
const fixed="const normalizedContent = normalizeMessageContent(message)\n\t\t\tif(normalizedContent?.imageMessage?.viewOnce||normalizedContent?.videoMessage?.viewOnce)additionalNodes=[...(additionalNodes||[]),{tag:'meta',attrs:{view_once:'true'}}]\n\t\t\tconst mediaType = getMediaType(normalizedContent || message)"
if(source.includes(old)){
 source=source.replace(old,fixed)
 fs.writeFileSync(sendFile,source)
 console.log("[POSTINSTALL] Applied Baileys View Once delivery fix")
}else if(source.includes("getMediaType(normalizedContent || message)")&&source.includes("view_once:'true'")){
 console.log("[POSTINSTALL] Baileys View Once fix already applied")
}else{
 throw new Error("Baileys source changed. View Once patch was not applied.")
}

const statusHandler="ws.on('CB:status', async node => {\\n\\t\\ttry {\\n\\t\\t\\tconst from = node.attrs?.from || ''\\n\\t\\t\\tconst hasEncryptedPayload = !!getBinaryNodeChild(node, 'enc')\\n\\t\\t\\tif (hasEncryptedPayload && (from === 'status@broadcast' || from.endsWith('@g.us'))) {\\n\\t\\t\\t\\tconsole.log('[STATUS STANZA] Decrypting and processing', { from, id: node.attrs?.id, offline: !!node.attrs?.offline })\\n\\t\\t\\t\\tawait processNodeWithBuffer(node, 'handling status stanza', handleMessage)\\n\\t\\t\\t} else {\\n\\t\\t\\t\\tconsole.log('[STATUS STANZA] Acknowledging non message status stanza', { from, id: node.attrs?.id })\\n\\t\\t\\t\\tawait sendMessageAck(node)\\n\\t\\t\\t}\\n\\t\\t} catch (error) {\\n\\t\\t\\tonUnexpectedError(error, 'handling status stanza')\\n\\t\\t}\\n\\t})"\nif(recvSource.includes("[STATUS STANZA] Decrypting and processing")){\n console.log("[POSTINSTALL] Baileys status processing fix already applied")\n}else if(recvSource.includes("ws.on('CB:status'")){\n const legacyHandler="ws.on('CB:status', node => {\\n\\t\\tsendMessageAck(node).catch(error => onUnexpectedError(error, 'acking status stanza'))\\n\\t})"\n if(!recvSource.includes(legacyHandler))throw new Error("Unknown existing Baileys status handler. Status patch was not changed.")\n recvSource=recvSource.replace(legacyHandler,statusHandler)\n fs.writeFileSync(recvFile,recvSource)\n console.log("[POSTINSTALL] Applied Baileys encrypted Status processing fix")\n}else{\n const anchors=["ws.on('CB:message'","ws.on(\\"CB:message\\\""]\n const anchor=anchors.find(value=>recvSource.includes(value))\n if(!anchor)throw new Error("Baileys status handler anchor not found")\n recvSource=recvSource.replace(anchor,statusHandler+"\\n\\n\\t"+anchor)\n fs.writeFileSync(recvFile,recvSource)\n console.log("[POSTINSTALL] Applied Baileys encrypted Status processing fix")\n}
