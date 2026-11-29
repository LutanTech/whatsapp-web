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

const statusHandler="ws.on('CB:status', node => {\n\t\tsendMessageAck(node).catch(error => onUnexpectedError(error, 'acking status stanza'))\n\t})"
if(recvSource.includes("ws.on('CB:status'")){
 console.log("[POSTINSTALL] Baileys status ack fix already applied")
}else{
 const anchors=["ws.on('CB:message'","ws.on(\"CB:message\""]
 const anchor=anchors.find(value=>recvSource.includes(value))
 if(!anchor)throw new Error("Baileys status handler anchor not found")
 recvSource=recvSource.replace(anchor,statusHandler+"\n\n\t"+anchor)
 fs.writeFileSync(recvFile,recvSource)
 console.log("[POSTINSTALL] Applied Baileys top level Status ack fix")
}
