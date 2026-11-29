const {
    downloadMediaMessage
} = require("@whiskeysockets/baileys")
const fs = require("fs")
const path = require("path")
const { get } = require("../lib/database")

function getQuotedMedia(msg) {
    const content = msg?.message
    console.log("[VV DEBUG] Incoming command",JSON.stringify({id:msg?.key?.id,jid:msg?.key?.remoteJid,fromMe:msg?.key?.fromMe,contentKeys:Object.keys(content||{})}))
    if (!content) {
        console.warn("[VV DEBUG] Command has no message content")
        return null
    }
    const context = content.extendedTextMessage?.contextInfo || content.imageMessage?.contextInfo || content.videoMessage?.contextInfo || content.audioMessage?.contextInfo || content.documentMessage?.contextInfo
    console.log("[VV DEBUG] Context",JSON.stringify({found:!!context,stanzaId:context?.stanzaId,remoteJid:context?.remoteJid,participant:context?.participant,quotedKeys:Object.keys(context?.quotedMessage||{})}))
    const quoted = context?.quotedMessage
    if (!quoted) {
        console.warn("[VV DEBUG] No quotedMessage found. Context keys:",Object.keys(context||{}))
        return null
    }
    let node = quoted
    const wrappers = []
    for (let i = 0; i < 12; i++) {
        const wrapper = ["ephemeralMessage","viewOnceMessage","viewOnceMessageV2","viewOnceMessageV2Extension","documentWithCaptionMessage"].find(key=>node?.[key]?.message)
        if (!wrapper) break
        wrappers.push(wrapper)
        node = node[wrapper].message
    }
    console.log("[VV DEBUG] Unwrapped quoted message",JSON.stringify({wrappers,keys:Object.keys(node||{})}))
    for (const [key, type] of [["imageMessage","image"],["videoMessage","video"],["audioMessage","audio"],["documentMessage","document"]]) {
        if (node[key]) {
            const media=node[key]
            const result={type,message:media,key:{remoteJid:context.remoteJid||msg.key?.remoteJid,id:context.stanzaId,participant:context.participant,fromMe:false}}
            console.log("[VV DEBUG] Media found",JSON.stringify({type,mediaKeyPresent:!!media.mediaKey,urlPresent:!!media.url,directPathPresent:!!media.directPath,mimetype:media.mimetype,fileLength:media.fileLength,quotedKey:result.key}))
            return result
        }
    }
    console.warn("[VV DEBUG] No supported media node found",JSON.stringify({keys:Object.keys(node||{})}))
    return null
}

function getOwnerJid(sock) {
    const id = sock?.user?.id
    if (!id) throw new Error("Unable to determine bot number")
    return id.split(":")[0] + "@s.whatsapp.net"
}

const automaticSendInFlight = new Set()
const automaticSendCompleted = new Map()
const AUTOMATIC_SEND_TTL = 10 * 60 * 1000

function isInternalViewOnceMessage(message) {
    return String(message?.key?.id || "").startsWith("INTERNAL-VV-")
}

function claimAutomaticSend(message) {
    const key = String(message?.key?.id || "")
    if (!key) return true
    const completedAt = automaticSendCompleted.get(key)
    if (completedAt && Date.now() - completedAt < AUTOMATIC_SEND_TTL) return false
    if (completedAt) automaticSendCompleted.delete(key)
    if (automaticSendInFlight.has(key)) return false
    automaticSendInFlight.add(key)
    return true
}

function releaseAutomaticSend(message, completed) {
    const key = String(message?.key?.id || "")
    if (!key) return
    automaticSendInFlight.delete(key)
    if (completed) automaticSendCompleted.set(key, Date.now())
}

async function executeMedia({sock,session,jid,media,replyMessage}) {
    if (!sock) throw new Error("Baileys socket is unavailable")
    if (!media?.type || !media?.message) {
        if (jid) await sock.sendMessage(jid,{text:"❌ Reply to a photo, video, audio, or document with *.vv*"},replyMessage ? {quoted:replyMessage} : undefined)
        return false
    }
    const isAutomatic = isInternalViewOnceMessage(replyMessage)
    if (isAutomatic && !claimAutomaticSend(replyMessage)) {
        console.warn(`[VV] Duplicate internal send suppressed: ${replyMessage.key.id}`)
        return true
    }
    let sentSuccessfully = false
    try {
        const ownerJid = getOwnerJid(sock)
        let buffer=null
        const quotedId=media.key?.id||""
        const sessionId=String(session?.id||"")
        if(sessionId&&quotedId){
            const row=await get("SELECT media_path,media_type,mime_type,file_name FROM messages WHERE session_id=? AND msg_id=? LIMIT 1",[sessionId,quotedId])
            console.log("[VV DEBUG] Stored original lookup",JSON.stringify({sessionId,quotedId,found:!!row,mediaPath:row?.media_path,mediaType:row?.media_type}))
            if(row?.media_path){
                const publicDir=path.resolve(process.cwd(),"public")
                const filePath=path.resolve(publicDir,String(row.media_path).replace(/^\/+/, ""))
                if(filePath.startsWith(publicDir+path.sep)&&fs.existsSync(filePath)&&fs.statSync(filePath).isFile()){
                    buffer=fs.readFileSync(filePath)
                    console.log("[VV DEBUG] Reusing stored media",JSON.stringify({filePath,size:buffer.length}))
                    media.type=row.media_type||media.type
                    media.message.mimetype=row.mime_type||media.message.mimetype
                    media.message.fileName=row.file_name||media.message.fileName
                }else console.warn("[VV DEBUG] Stored media file unavailable",JSON.stringify({filePath,exists:fs.existsSync(filePath)}))
            }
        }
        if(!buffer){
            const downloadMessage={key:media.key||replyMessage?.key,message:{[`${media.type}Message`]:media.message}}
            console.log("[VV DEBUG] Download starting",JSON.stringify({type:media.type,key:downloadMessage.key,mediaKeyPresent:!!media.message.mediaKey,urlPresent:!!media.message.url,directPathPresent:!!media.message.directPath,mimetype:media.message.mimetype,fileLength:media.message.fileLength,ownerJid}))
            buffer=await downloadMediaMessage(downloadMessage,"buffer",{},{logger:console,reuploadRequest:async msg=>sock.updateMediaMessage(msg)})
        }
        console.log("[VV DEBUG] Download returned",JSON.stringify({type:media.type,bufferLength:buffer?.length||0}))
        if (!buffer) throw new Error("Media download returned empty data")
        if (media.type === "image") {
            await sock.sendMessage(ownerJid,{image:buffer,caption:media.message.caption||"✅ Image"})
        } else if (media.type === "video") {
            await sock.sendMessage(ownerJid,{video:buffer,caption:media.message.caption||"✅ Video"})
        } else if (media.type === "audio") {
            await sock.sendMessage(ownerJid,{audio:buffer,mimetype:media.message.mimetype||"audio/mp4",ptt:media.message.ptt||false})
        } else if (media.type === "document") {
            await sock.sendMessage(ownerJid,{document:buffer,mimetype:media.message.mimetype||"application/octet-stream",fileName:media.message.fileName||"file"})
        } else {
            throw new Error(`Unsupported media type: ${media.type}`)
        }
        sentSuccessfully = true
        console.log(`[VV] ${media.type} sent to owner`)
        return true
    } catch (error) {
        console.error("[VV DEBUG] Failure details",JSON.stringify({name:error?.name,message:error?.message,stack:error?.stack,mediaType:media?.type,quotedKey:media?.key||replyMessage?.key}))
        console.error("[VV] Error:",error)
        return false
    } finally {
        if (isAutomatic) releaseAutomaticSend(replyMessage,sentSuccessfully)
    }
}

async function execute({sock,session,message,jid}) {
    console.log("[VV DEBUG] Execute called",JSON.stringify({jid,commandId:message?.key?.id}))
    const media = getQuotedMedia(message)
    console.log("[VV DEBUG] Extraction result",JSON.stringify({found:!!media,type:media?.type,quotedMessageId:media?.key?.id}))
    return executeMedia({sock,session,jid,media,replyMessage:message})
}

module.exports = {
    name: "vv",
    aliases: ["😋","😎","😘","😢"],
    execute,
    executeMedia
}
