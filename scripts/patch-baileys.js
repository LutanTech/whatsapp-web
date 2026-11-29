const fs=require("fs")
const path=require("path")
const entry=require.resolve("@whiskeysockets/baileys")
const file=path.join(path.dirname(entry),"Socket","messages-send.js")
if(!fs.existsSync(file))throw new Error("Baileys messages-send.js was not found")
let source=fs.readFileSync(file,"utf8")
const old="const mediaType = getMediaType(message)"
const fixed="const normalizedContent = normalizeMessageContent(message)\n\t\t\tif(normalizedContent?.imageMessage?.viewOnce||normalizedContent?.videoMessage?.viewOnce)additionalNodes=[...(additionalNodes||[]),{tag:'meta',attrs:{view_once:'true'}}]\n\t\t\tconst mediaType = getMediaType(normalizedContent || message)"
if(source.includes(old)){
 source=source.replace(old,fixed)
 fs.writeFileSync(file,source)
 console.log("[POSTINSTALL] Applied Baileys View Once delivery fix")
}else if(source.includes("getMediaType(normalizedContent || message)")&&source.includes("view_once:'true'")){
 console.log("[POSTINSTALL] Baileys View Once fix already applied")
}else{
 throw new Error("Baileys source changed. View Once patch was not applied.")
}
