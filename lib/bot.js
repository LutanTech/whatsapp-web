const {getCommand}=require("./commands")
const { recordMessage }=require("./messages")
const {getProfilePictureUrl}=require("./avatars")
const {inspect}=require("util")
const {downloadMediaMessage}=require("@whiskeysockets/baileys")
const {getSession } = require('./sessions')
const fs=require("fs")
const path=require("path")
const {spawn}=require("child_process")
const sharp=require("sharp")
const {all, run, get}=require("./database")
const LOG_FILE=path.join(__dirname,"bot_debug.log")
const logStream=fs.createWriteStream(LOG_FILE,{flags:"a"})
let pendingClientIds=new Map()
const msgs=require("./messages")
const {parseLink}=require("./linkParser")
const FFMPEG="/home3/tunujournl/repositories/web/bin/ffmpeg"
const crypto=require("crypto")

function setPendingIds(ids){
    pendingClientIds.clear()
    for(const[id,value] of ids)pendingClientIds.set(id,value)
}

function writeLogToFile(level,args){
    const timestamp=new Date().toISOString()
    const formattedArgs=args.map(arg=>{
        if(typeof arg==="string")return arg
        if(arg instanceof Error)return arg.stack||arg.message
        try{return JSON.stringify(arg)}catch{return inspect(arg,{depth:4})}
    }).join(" ")
    logStream.write(`[${timestamp}] [${level.toUpperCase()}] ${formattedArgs}\n`)
}

const originalLog=console.log
const originalError=console.error
const originalWarn=console.warn
const originalInfo=console.info

console.log=(...args)=>{
    writeLogToFile("info",args)
    originalLog.apply(console,args)
}
console.error=(...args)=>{
    writeLogToFile("error",args)
    originalError.apply(console,args)
}
console.warn=(...args)=>{
    writeLogToFile("warn",args)
    originalWarn.apply(console,args)
}
console.info=(...args)=>{
    writeLogToFile("info",args)
    originalInfo.apply(console,args)
}


const PREFIX=process.env.PREFIX||"."
const groupCache=new Map()
const channelCache=new Map()
const commandInFlight=new Set()
const commandCompleted=new Map()
const COMMAND_DEDUPE_TTL=10*60*1000

const MEDIA_DIR=path.join(__dirname,"uploads")
const IMAGE_DIR=path.join(MEDIA_DIR,"images")
const VIDEO_DIR=path.join(MEDIA_DIR,"videos")
const AUDIO_DIR=path.join(MEDIA_DIR,"audio")
const DOC_DIR=path.join(MEDIA_DIR,"documents")
const STICKER_DIR=path.join(MEDIA_DIR,"stickers")
const STATUS_DIR=path.join(MEDIA_DIR,"statuses")
const VIEW_ONCE_DIR=path.join(MEDIA_DIR,"viewonce")

for(const d of[IMAGE_DIR,VIDEO_DIR,AUDIO_DIR,DOC_DIR,STICKER_DIR,STATUS_DIR,VIEW_ONCE_DIR])
    fs.mkdirSync(d,{recursive:true})

function normalizeJid(jid){
    return jid?String(jid).replace(/:\d+@/,"@"):""
}

function getOwnerJid(sock){
    const id=sock?.user?.id
    return id?id.split(":")[0]+"@s.whatsapp.net":""
}

function unwrapMessage(message){
    let c=message?.message
    let depth=0
    while(c&&depth<10){
        depth++
        if(c.ephemeralMessage?.message)c=c.ephemeralMessage.message
        else if(c.viewOnceMessage?.message)c=c.viewOnceMessage.message
        else if(c.viewOnceMessageV2?.message)c=c.viewOnceMessageV2.message
        else if(c.viewOnceMessageV2Extension?.message)c=c.viewOnceMessageV2Extension.message
        else break
    }
    return c||null
}

function isViewOnceMessage(message){
    if(message?.key?.isViewOnce)return true
    const queue=[message?.message||message]
    const seen=new Set()
    while(queue.length){
        const c=queue.shift()
        if(!c||typeof c!=="object"||seen.has(c))continue
        seen.add(c)
        if(c.viewOnceMessage||c.viewOnceMessageV2||c.viewOnceMessageV2Extension||c.imageMessage?.viewOnce||c.videoMessage?.viewOnce)return true
        for(const key of ["ephemeralMessage","viewOnceMessage","viewOnceMessageV2","viewOnceMessageV2Extension","message"])
            if(c[key]?.message)queue.push(c[key].message)
    }
    return false
}

function isStatusMessage(message){
    const key=message?.key||{}
    return key.remoteJid==="status@broadcast"||
        key.remoteJidAlt==="status@broadcast"||
        key.participant==="status@broadcast"||
        key.participantAlt==="status@broadcast"
}

function findMediaPayload(message){
    const types={imageMessage:["image","image/jpeg"],videoMessage:["video","video/mp4"],audioMessage:["audio","audio/ogg"],documentMessage:["document","application/octet-stream"],stickerMessage:["sticker","image/webp"]}
    const queue=[message?.message||message]
    const seen=new Set()
    while(queue.length){
        const node=queue.shift()
        if(!node||typeof node!=="object"||seen.has(node))continue
        seen.add(node)
        for(const [key,[type,defaultMime]] of Object.entries(types)){
            const media=node[key]
            if(media&&typeof media==="object")return{key,type,media,content:node,defaultMime}
        }
        for(const value of Object.values(node))if(value&&typeof value==="object")queue.push(value)
    }
    return null
}

function getMediaInfo(message){
    const found=findMediaPayload(message)
    if(!found)return{type:"",mimetype:"",fileName:"",size:0,directPath:"",url:"",mediaKey:null,fileEncSha256:null}
    const{x:media}= {x:found.media}
    return{type:found.type,mimetype:media.mimetype||found.defaultMime,fileName:media.fileName||"",size:Number(media.fileLength||0),directPath:media.directPath||"",url:media.url||"",mediaKey:media.mediaKey||null,fileEncSha256:media.fileEncSha256||null}
}
function getMessageContent(message){
    return unwrapMessage(message)
}

function getText(message){
    const c=unwrapMessage(message)
    if(!c)return ""
    return c.conversation||
        c.extendedTextMessage?.text||
        c.imageMessage?.caption||
        c.videoMessage?.caption||
        c.documentMessage?.caption||
        c.audioMessage?.caption||
        c.buttonsResponseMessage?.selectedButtonId||
        c.buttonsResponseMessage?.selectedDisplayText||
        c.templateButtonReplyMessage?.selectedId||
        c.templateButtonReplyMessage?.selectedDisplayText||
        c.listResponseMessage?.singleSelectReply?.selectedRowId||
        c.listResponseMessage?.title||
        ""
}

function getMessageText(message){
    if(!message)return ""
    return message.conversation||
        message.extendedTextMessage?.text||
        message.imageMessage?.caption||
        message.videoMessage?.caption||
        message.documentMessage?.caption||
        message.audioMessage?.caption||
        message.buttonsResponseMessage?.selectedDisplayText||
        message.listResponseMessage?.title||
        message.templateButtonReplyMessage?.selectedDisplayText||
        ""
}

function normalizePhone(phone){
    let p=String(phone||"").replace(/\D/g,"")
    if(p.startsWith("254"))return p
    if(p.startsWith("0"))return"254"+p.slice(1)
    return p
}

function clean(value){
    return value==null?"":String(value).trim()
}

function validSenderName(name){
    if(!name)return false
    name=String(name).trim()
    return name.length>=1&&name.length<=80
}

function cleanSenderName(name,fallback=""){
    if(validSenderName(name))return String(name).trim()
    if(validSenderName(fallback))return String(fallback).trim()
    return ""
}

function unsavedName(name){
    name=clean(name)
    if(!name)return ""
    return name.startsWith("~")?name:`~${name}`
}
async function getStoredContact(jid,sessionId){


    if(!jid||!sessionId)
        return null

    let phone=String(jid)
        .split("@")[0]
        .split(":")[0]

    phone=phone.replace(/\D/g,"")

    let alternate=phone

    if(phone.startsWith("254")){

        alternate="0"+phone.slice(3)

    }else if(phone.startsWith("0")){

        alternate="254"+phone.slice(1)

    }


    const rows=await all(`
        SELECT *
        FROM contacts
        WHERE session=?
        AND (
            REPLACE(phone,'+','')=?
            OR REPLACE(phone,'+','')=?
        )
        LIMIT 1
    `,[
        sessionId,
        phone,
        alternate
    ])


    return rows[0]||null
}

async function updateAbout(sock,sessionId,jid) {
    try {
        if(!sock||!sessionId||!jid||jid==="status@broadcast"||jid.endsWith("@g.us")||jid.endsWith("@newsletter"))return
        const result=await sock.fetchStatus(jid)
        const about=typeof result?.status==="string"?result.status:""
        await run(`
            INSERT INTO abouts (session_id,jid,about,updated_at)
            VALUES (?,?,?,strftime('%s','now'))
            ON CONFLICT(session_id,jid)
            DO UPDATE SET about=excluded.about,updated_at=excluded.updated_at
        `,[sessionId,jid,about])
        return about
    }catch(err){
        console.error("[ABOUT]",err.message)
        return ""
    }
}

async function getSavedContactName(session,jid){

    if(!jid)
        return ""

    let target=normalizeJid(jid)

    if(target.endsWith("@lid")){

        try{

            const mapping=session?.sock?.signalRepository?.lidMapping

            if(mapping&&typeof mapping.getPNForLID==="function"){
                target=await mapping.getPNForLID(target)||""
            }

        }catch(e){

            console.warn(
                "[CONTACT] LID resolution failed:",
                target,
                e.message
            )

        }

    }

    if(!target)
        return ""

    const contact=await getStoredContact(
        target,
        session.id
    )

    return clean(contact?.name)
}

async function getContact(session,jid){
    if(!jid)return null

    const sock=session?.sock
    const normalized=normalizeJid(jid)

    if(normalized.endsWith("@lid")){
        try{
            const lidMapping=sock?.signalRepository?.lidMapping

            if(lidMapping&&typeof lidMapping.getPNForLID==="function"){
                const phoneJid=await lidMapping.getPNForLID(normalized)

                if(phoneJid){
                    const stored=await getStoredContact(phoneJid)
                    if(stored)return stored
                }
            }
        }catch(e){
            console.warn("[CONTACT] LID resolution failed:",normalized,e.message)
        }
    }

    if(!normalized.endsWith("@lid")){
        const stored=await getStoredContact(normalized)
        if(stored)return stored
    }

    const contacts=
        session?.contacts||
        session?.store?.contacts||
        sock?.store?.contacts||
        sock?.contacts||
        {}

    if(contacts instanceof Map){
        return contacts.get(jid)||
            contacts.get(normalized)||
            Array.from(contacts.values()).find(c=>
                c?.id===jid||
                c?.id===normalized||
                c?.lid===jid||
                c?.lid===normalized||
                c?.pn===jid||
                c?.pn===normalized
            )||null
    }

    return contacts[jid]||
        contacts[normalized]||
        Object.values(contacts).find(c=>
            c?.id===jid||
            c?.id===normalized||
            c?.lid===jid||
            c?.lid===normalized||
            c?.pn===jid||
            c?.pn===normalized
        )||null
}

async function getSavedContactName(session,jid){



    if(!jid)
        return ""

    let target=normalizeJid(jid)



    if(target.endsWith("@lid")){

        try{

            const mapping=session?.sock?.signalRepository?.lidMapping



            if(mapping&&typeof mapping.getPNForLID==="function"){

                const resolved=await mapping.getPNForLID(target)



                target=resolved||""
            }

        }catch(e){

            console.error(
                "[NAME] LID RESOLUTION FAILED",
                target,
                e.message
            )

        }

    }

    if(!target){
        return ""
    }

    const contact=await getStoredContact(
        target,
        session.id
    )


    return clean(contact?.name)
}
function findContact(session,query){
    if(!query)return null

    const rawContacts=
        session?.contacts||
        session?.store?.contacts||
        session?.sock?.store?.contacts||
        session?.sock?.contacts||
        {}

    const contactsList=
        rawContacts instanceof Map
            ?Array.from(rawContacts.values())
            :Object.values(rawContacts)

    const q=String(query).trim().toLowerCase()
    const cleanPhone=q.replace(/[^0-9]/g,"")

    return contactsList.find(c=>{
        if(!c||(!c.name&&!c.verifiedName))return false

        const cId=c.id?String(c.id).toLowerCase():""
        const cPhone=c.phoneNumber?String(c.phoneNumber):""
        const cName=c.name?String(c.name).toLowerCase():""
        const cVerified=c.verifiedName?String(c.verifiedName).toLowerCase():""

        return cId===q||
            (cleanPhone&&cPhone&&cPhone.includes(cleanPhone))||
            cName.includes(q)||
            cVerified.includes(q)
    })||null
}

function searchContacts(session,query=""){
    const rawContacts=
        session?.contacts||
        session?.store?.contacts||
        session?.sock?.store?.contacts||
        session?.sock?.contacts||
        {}

    const contactsList=
        rawContacts instanceof Map
            ?Array.from(rawContacts.values())
            :Object.values(rawContacts)

    const savedContacts=contactsList.filter(c=>Boolean(c?.name||c?.verifiedName))
    if(!query)return savedContacts

    const q=String(query).trim().toLowerCase()
    const cleanPhone=q.replace(/[^0-9]/g,"")

    return savedContacts.filter(c=>{
        const cId=c.id?String(c.id).toLowerCase():""
        const cPhone=c.phoneNumber?String(c.phoneNumber):""
        const cName=c.name?String(c.name).toLowerCase():""
        const cVerified=c.verifiedName?String(c.verifiedName).toLowerCase():""

        return cId.includes(q)||
            (cleanPhone&&cPhone.includes(cleanPhone))||
            cName.includes(q)||
            cVerified.includes(q)
    })
}


async function getGroupMetadata(sock,jid){
    if(!sock||!jid?.endsWith("@g.us"))return ""

    const cached=groupCache.get(jid)

    if(cached&&Date.now()-cached.timestamp<30*60*1000)
        return cached.name

    try{
        const metadata=await sock.groupMetadata(jid)
        const name=metadata?.subject||""

        groupCache.set(jid,{
            name,
            timestamp:Date.now()
        })

        return name
    }catch{
        return ""
    }
}

function parseNewsletterMeta(meta){
    if(!meta||typeof meta!=="object")
        return{name:"",icon:""}

    const text=v=>{
        if(!v)return ""
        if(typeof v==="string")return v.trim()
        if(typeof v?.text==="string")return v.text.trim()
        return ""
    }

    const name=
        text(meta.name)||
        text(meta.thread_metadata?.name)||
        text(meta.subject)

    let icon=""

    if(typeof meta.picture==="string")
        icon=meta.picture
    else if(typeof meta.picture?.url==="string")
        icon=meta.picture.url
    else if(typeof meta.thread_metadata?.picture?.url==="string")
        icon=meta.thread_metadata.picture.url
    else if(typeof meta.preview==="string")
        icon=meta.preview

    return{name,icon}
}

async function getChannelMetadata(sock,jid){
    if(!sock||!jid?.endsWith("@newsletter"))
        return{name:"",icon:""}

    const cached=channelCache.get(jid)

    if(cached&&Date.now()-cached.timestamp<30*60*1000)
        return cached

    try{
        if(typeof sock.newsletterMetadata!=="function")
            return{name:"",icon:""}

        const meta=await sock.newsletterMetadata("jid",jid)
        const result=parseNewsletterMeta(meta)

        if(result.name){
            channelCache.set(jid,{
                ...result,
                timestamp:Date.now()
            })
        }

        return result
    }catch{
        return{name:"",icon:""}
    }
}

async function deleteCommand(sock,message){
    if(!sock?.sendMessage||!message?.key)return
}

async function executeCommand(session,message,jid,sender,text){
    const body=text.slice(PREFIX.length).trim()
    if(!body)return false

    const parts=body.split(/\s+/)
    const name=parts.shift()?.toLowerCase()
    const command=getCommand?.(name)

    if(!command)return false

    const messageId=message?.key?.id
    const requestKey=`${session?.id||"default"}:${jid}:${messageId||"no-id"}:${name}`
    const completedAt=commandCompleted.get(requestKey)

    if(
        commandInFlight.has(requestKey)||
        (completedAt&&Date.now()-completedAt<COMMAND_DEDUPE_TTL)
    ){
        console.warn(`[CMD] Duplicate command suppressed: ${requestKey}`)
        return false
    }

    if(completedAt)commandCompleted.delete(requestKey)
    commandInFlight.add(requestKey)

    try{
        await command.execute({
            sock:session.sock,
            session,
            message,
            jid,
            sender,
            text,
            args:parts,
            isGroup:jid.endsWith("@g.us"),
            command:name,
            getProfilePictureUrl,
            getSavedContactName:targetJid=>getSavedContactName(session,targetJid)
        })
        return true
    }finally{
        commandInFlight.delete(requestKey)
        commandCompleted.set(requestKey,Date.now())
    }
}

async function downloadMedia(session,message){
    try{
        const found=findMediaPayload(message)
        if(!found)throw new Error("Media payload missing: "+JSON.stringify({messageKeys:Object.keys(message?.message||{}),hasMessage:!!message?.message}))
        const{media,key}=found
        console.log("[MEDIA PAYLOAD]",JSON.stringify({id:message?.key?.id,type:found.type,url:media?.url,directPath:media?.directPath,mimetype:media?.mimetype,mediaKey:!!media?.mediaKey},null,2))
        if(!media.mediaKey)throw new Error("Media key missing: "+JSON.stringify({type:found.type,mediaKeys:Object.keys(media||{}),id:message?.key?.id}))
        const normalizedMessage={...message,message:{[key]:media}}
        const buffer=await downloadMediaMessage(normalizedMessage,"buffer",{host:media?.url==="https://a.whatsapp.net"?"mmg.whatsapp.net":undefined},{
            logger:console,
            reuploadRequest:async msg=>session.sock.updateMediaMessage(msg)
        })
        if(!buffer?.length)throw new Error("Baileys returned an empty media buffer")
        console.log("[MEDIA DOWNLOAD] Success",{id:message.key?.id,type:found.type,mime:media.mimetype,size:buffer.length})
        return{buffer,media,content:found.content}
    }catch(e){
        console.error("[MEDIA DOWNLOAD]",message?.key?.id,e.stack||e.message)
        console.error("[MEDIA DOWNLOAD CAUSE]",message?.key?.id,e?.cause||e?.cause?.cause||"No cause available")
        if(e?.cause)
            console.error("[MEDIA DOWNLOAD CAUSE DETAILS]",message?.key?.id,{
                name:e.cause.name,
                code:e.cause.code,
                errno:e.cause.errno,
                syscall:e.cause.syscall,
                address:e.cause.address,
                port:e.cause.port,
                message:e.cause.message
            })
        return null
    }
}
function scan(){
    const hashes=new Map()
    function walk(dir){
        if(!fs.existsSync(dir))return
        for(const item of fs.readdirSync(dir,{withFileTypes:true})){
            const file=path.join(dir,item.name)
            if(item.isDirectory())walk(file)
            else if(item.isFile()&&item.name.toLowerCase().endsWith(".webp")){
                try{
                    const hash=crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex")
                    if(!hashes.has(hash))hashes.set(hash,[])
                    hashes.get(hash).push(file)
                }catch(e){console.error("[SCAN]",file,e.message)}
            }
        }
    }
    walk(MEDIA_DIR)
    return [...hashes.entries()].filter(([,files])=>files.length>1).map(([hash,files])=>({hash,files}))
}

async function saveMedia(session,message,type,directory,prefix){
    try{
        const result=await downloadMedia(session,message)
        if(!result)return ""

        const{buffer,media}=result
        fs.mkdirSync(directory,{recursive:true})

        if(type==="sticker"){
        const hash=crypto.createHash("sha256").update(buffer).digest("hex")
        let existing=""
    
        function scan(dir){
            for(const item of fs.readdirSync(dir,{withFileTypes:true})){
                const file=path.join(dir,item.name)
    
                if(item.isDirectory()){
                    const found=scan(file)
                    if(found)return found
                }else if(item.name.endsWith(".webp")){
                    const current=crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex")
                    if(current===hash)return file
                }
            }
            return ""
        }
    
        existing=scan(MEDIA_DIR)
    
        if(existing){
            return `/uploads/${path.relative(MEDIA_DIR,existing).replace(/\\/g,"/")}`
        } }
        
        const id=message.key?.id||`${Date.now()}_${Math.random().toString(36).slice(2)}`
        let file=""

        if(type==="image")file=path.join(directory,`${prefix}_${id}.jpg`)
        else if(type==="video")file=path.join(directory,`${prefix}_${id}.mp4`)
        else if(type==="audio")file=path.join(directory,`${prefix}_${id}.m4a`)
        else if(type==="sticker")file=path.join(directory,`${prefix}_${id}.webp`)
        else if(type==="document"){
            const ext=path.extname(media.fileName||"").replace(".","")||"bin"
            file=path.join(directory,`${prefix}_${id}.${ext}`)
        }else return ""

        fs.writeFileSync(file,buffer)

        return `/uploads/${path.relative(MEDIA_DIR,file).replace(/\\/g,"/")}`
    }catch(e){
        console.error("[SAVE MEDIA]",e.message)
        return ""
    }
}



function extractText(message){
    if(!message)
        return ""

    if(message.ephemeralMessage?.message)
        return extractText(message.ephemeralMessage.message)

    if(message.viewOnceMessage?.message)
        return extractText(message.viewOnceMessage.message)

    if(message.viewOnceMessageV2?.message)
        return extractText(message.viewOnceMessageV2.message)

    if(message.viewOnceMessageV2Extension?.message)
        return extractText(message.viewOnceMessageV2Extension.message)

    if(message.editedMessage?.message)
        return extractText(message.editedMessage.message)

    if(message.documentWithCaptionMessage?.message)
        return extractText(message.documentWithCaptionMessage.message)

    if(message.newsletterAdminInviteMessage){
        return message.newsletterAdminInviteMessage.caption||""
    }

    return (
        message.conversation ||
        message.extendedTextMessage?.text ||
        message.imageMessage?.caption ||
        message.videoMessage?.caption ||
        message.documentMessage?.caption ||
        message.buttonsResponseMessage?.selectedDisplayText ||
        message.listResponseMessage?.title ||
        message.templateButtonReplyMessage?.selectedDisplayText ||
        message.interactiveResponseMessage?.body?.text ||
        ""
    )
}



async function handleMessage(session,message,isHistory=false){
    console.log("[MSG TRACE] ENTER",{
        session_id:session?.id,
        id:message?.key?.id,
        remoteJid:message?.key?.remoteJid,
        remoteJidAlt:message?.key?.remoteJidAlt,
        participant:message?.key?.participant,
        messageKeys:message?.message?Object.keys(message.message):[],
        isHistory
    })
    const content=message.message||{}

    if(content.protocolMessage?.editedMessage){
        const protocol=content.protocolMessage
        const targetKey=protocol.key||{}
        const targetId=String(targetKey.id||"").trim()
        const edited=protocol.editedMessage
        const editedText=extractText(edited)
        const editedMedia=findMediaPayload({message:edited})
        const editedMediaInfo=getMediaInfo({message:edited})

        console.log("[MSG TRACE] EDIT",{
            id:message?.key?.id,
            targetId,
            remoteJid:targetKey.remoteJid||message?.key?.remoteJid,
            text:editedText,
            mediaType:editedMediaInfo?.type||""
        })

        if(targetId){
            try{
                const result=await run(
                    `UPDATE messages
                     SET text=?,
                         media_type=?,
                         mime_type=?,
                         file_name=?,
                         media_size=?,
                         direct_path=?,
                         media_url=?,
                         media_key=?,
                         file_enc_sha256=?
                     WHERE session_id=? AND msg_id=?`,
                    [
                        editedText,
                        editedMediaInfo?.type||"",
                        editedMediaInfo?.mimetype||"",
                        editedMediaInfo?.fileName||"",
                        editedMediaInfo?.size||0,
                        editedMedia?.media?.directPath||null,
                        editedMedia?.media?.url||null,
                        editedMedia?.media?.mediaKey
                            ?Buffer.from(editedMedia.media.mediaKey).toString("base64")
                            :null,
                        editedMedia?.media?.fileEncSha256
                            ?Buffer.from(editedMedia.media.fileEncSha256).toString("base64")
                            :null,
                        session.id,
                        targetId
                    ]
                )

                if(result?.changes){
                    const updated=await get(
                        `SELECT * FROM messages WHERE session_id=? AND msg_id=? LIMIT 1`,
                        [session.id,targetId]
                    )
                    if(updated){
                        updated.edited=true
                        msgs.emitMessage(session.id,updated,"message-update")
                        console.log("[MSG TRACE] EDIT SAVED",{targetId,changes:result.changes})
                    }
                }else{
                    console.warn("[MSG TRACE] EDIT TARGET NOT FOUND",{session_id:session.id,targetId})
                }
            }catch(e){
                console.error("[MSG TRACE] EDIT FAILED",{targetId,error:e.message})
            }
        }
        return
    }

    if(
        !content||
        typeof content!=="object"||
        content.pollUpdateMessage||
        message.messageStubType
    ){
        console.log("[MSG TRACE] RETURN BEFORE CLASSIFY",{
            id:message?.key?.id,
            remoteJid:message?.key?.remoteJid,
            reason:!content?"no_content":typeof content!=="object"?"invalid_content":content.pollUpdateMessage?"pollUpdateMessage":message.messageStubType?"messageStubType":"unknown"
        })
        return
    }

        const mediaPayload=findMediaPayload(message)
        const media=getMediaInfo(message)
    const isViewOnce=isViewOnceMessage(message)
    const mediaSnapshot=mediaPayload?{...message,message:{[mediaPayload.key]:{...mediaPayload.media}}}:null

    const key=message.key||{}
        const jid=key.remoteJid||""
        const isGroup=jid.endsWith("@g.us")
        
        const sender=isGroup
            ?String(
                key.participant||
                key.participantAlt||
                key.participantPn||
                message.participant||
                ""
            ).trim()
            :String(key.participant||jid).trim()
        
        if(isGroup&&!sender){
            console.warn("[MSG] Group participant missing:",{
                id:key.id,
                key,
                pushName:message.pushName
            })
        }
    const reaction=content.reactionMessage||null
    const isStatus=jid==="status@broadcast"

    console.log("[MSG TRACE] CLASSIFIED",{
        id:key.id,
        jid,
        sender,
        isStatus,
        isHistory,
        isViewOnce,
        mediaType:media?.type||""
    })

    if(isHistory){
        console.log("[MSG TRACE] HISTORY BRANCH",{
            id:key.id,
            jid,
            isStatus
        })
        try{
            const fromMe=message.key?.fromMe?1:0
            const historySender=isGroup&&fromMe
                ?session.id
                :sender
            const groupName=isGroup
                ?await getGroupMetadata(session.sock,jid)
                :""
            const senderName=fromMe&&isGroup
                ?clean(session.sock?.user?.name||"")
                :await getSavedContactName(session,sender)||message.pushName||""
            const saved=await recordMessage({
                session,
                session_id:session.id,
                key:message.key,
                message:message.message,
                is_history:true,
                skip_emit:true,
                is_status:isStatus,
                jid,
                sender:historySender,
                from_me:fromMe,
                msg_id:message.key?.id,
                push_name:message.pushName,
                timestamp:message.messageTimestamp,
                chat_avatar:"",
                sender_avatar:"",
                group_name:groupName,
                channel_name:"",
                contact_name:"",
                sender_name:senderName,
                owner_name:session.phone||"",
                quoted:null,
                reaction:reaction?.text||"",
                reaction_msg_id:reaction?.key?.id||"",
                clientId:"",
                direct_path:null,
                media_url:null,
                media_key:null,
                file_enc_sha256:null,
                file_name:"",
                newsletter_jid:null,
                newsletter_name:null,
                invite_expiration:null,
                link_url:"",
                link_title:"",
                link_description:"",
                link_image:"",
                link_site_name:"",
                link_type:""
            })
            if(saved){
                console.log(`[HISTORY] ${session.id} saved ${saved.msg_id}`)
                if(!isViewOnce&&media.type){
                    const dir=isStatus
                        ?STATUS_DIR
                        :media.type==="image"
                            ?IMAGE_DIR
                            :media.type==="video"
                                ?VIDEO_DIR
                                :media.type==="audio"
                                    ?AUDIO_DIR
                                    :media.type==="sticker"
                                        ?STICKER_DIR
                                        :DOC_DIR
                    setImmediate(async()=>{
                        try{
                            const mediaPath=await saveMedia(
                                session,
                                mediaSnapshot||message,
                                media.type,
                                dir,
                                isStatus?"status":media.type
                            )
                            if(!mediaPath)return
                            await run(
                                `UPDATE messages SET media_path=? WHERE id=?`,
                                [mediaPath,saved.id]
                            )
                            console.log("[HISTORY MEDIA SAVED]",{
                                id:saved.msg_id,
                                mediaType:media.type,
                                mediaPath
                            })
                        }catch(e){
                            console.error("[HISTORY MEDIA] failed",key.id,e.message)
                        }
                    })
                }
            }
        }catch(e){
            console.error(`[HISTORY] ${session.id} failed ${key.id}:`,e.message)
        }
        return
    }

    console.log("[MSG TRACE] LIVE BRANCH",{
        id:key.id,
        jid,
        isStatus
    })

    let chatAvatar=""
    let senderAvatar=""
    let groupName=""
    let channelName=""


    if(reaction&&!String(reaction.text||"").trim()){
        const targetId=String(reaction.key?.id||"").trim()
    
        if(targetId&&isStatus){
            const updated=await get(`
                SELECT *
                FROM messages
                WHERE session_id=?
                AND reaction_msg_id=?
                AND is_status=1
                LIMIT 1
            `,[session.id,targetId])
    
            if(updated){
                await run(`
                    DELETE FROM messages
                    WHERE id=?
                `,[updated.id])
    
                updated.status_type="remove_reaction"
    
                msgs.emitMessage(
                    session.id,
                    updated,
                    "message"
                )
            }
    
            return
        }
    
        if(targetId){
            await run(`
                DELETE FROM messages
                WHERE session_id=?
                AND msg_id=?
                AND reaction=''
            `,[session.id,targetId])
        }
    
        return
    }
   

    const clientId=pendingClientIds.get(
        `${session.id}:${message.key?.id}`
    )||""
    
    if(clientId){
        pendingClientIds.delete(
            `${session.id}:${message.key?.id}`
        )
    }

    const text=extractText(message.message)

    if(text.startsWith(PREFIX)){
    const commandName=text.slice(PREFIX.length).trim().split(/\s+/)[0]?.toLowerCase()
    const publicCommands=["isbn"]

    if(key.fromMe||publicCommands.includes(commandName)){
        if(key.fromMe)await deleteCommand(session.sock,message)

        try{
            await executeCommand(session,message,jid,sender,text)
        }catch(e){
            console.error("[CMD]",e.message)
        }
    }

    return
}

if(isStatus){
        chatAvatar=""
        senderAvatar=""
    }else if(jid.endsWith("@g.us")){

            groupName=await getGroupMetadata(
                session.sock,
                jid
            )

            chatAvatar=await getProfilePictureUrl(
                session.sock,
                jid
            )

        }else if(jid.endsWith("@newsletter")){

            const meta=await getChannelMetadata(
                session.sock,
                jid
            )

            channelName=meta.name
            groupName=meta.name

            chatAvatar=
                meta.icon||
                await getProfilePictureUrl(
                    session.sock,
                    jid
                )

        }else{

            chatAvatar=await getProfilePictureUrl(
                session.sock,
                jid
            )

        }

        senderAvatar=
            sender&&sender!==jid
                ? await getProfilePictureUrl(
                    session.sock,
                    sender
                )
                : chatAvatar

    

    const ownerName=session.phone||""

    let contactName=""

    const urlMatch=text.match(/https?:\/\/[^\s]+/i)
    let linkPreview=null

    if(urlMatch){
        linkPreview=await parseLink(urlMatch[0])
    }


    contactName=await getSavedContactName(
            session,
            sender
        )

    if(
        !isStatus&&
        !jid.endsWith("@g.us")&&
        !jid.endsWith("@newsletter")
    ){

        const aboutJid=key.fromMe
            ? jid
            : sender

        if(aboutJid){

            await updateAbout(
                session.sock,
                session.id||"default",
                aboutJid
            )

        }

    }

    let quoted=null

    const contextInfo=
        message.message?.extendedTextMessage?.contextInfo||
        message.message?.imageMessage?.contextInfo||
        message.message?.videoMessage?.contextInfo||
        message.message?.documentMessage?.contextInfo||
        message.message?.audioMessage?.contextInfo||
        message.message?.stickerMessage?.contextInfo

    if(contextInfo?.quotedMessage){

        const quotedSender=
            contextInfo.participant||""

        let quotedName=""

            quotedName=await getSavedContactName(
                session,
                quotedSender
            )

        quoted={
            id:contextInfo.stanzaId||"",
            sender:quotedSender,
            sender_name:quotedName,
            text:
                extractText(
                    contextInfo.quotedMessage
                )||""
        }

    }


    

    let saved

    try{


        saved=await recordMessage({
            session,
            session_id:session.id,
            key:message.key,
            message:message.message,
            is_history:isHistory,
            is_status:isStatus,
            is_view_once:isViewOnce,
            media_type:media.type,
            mime_type:media.mimetype,
            media_size:media.size,
            jid,
            sender,
            from_me:message.key?.fromMe?1:0,
            msg_id:message.key?.id,
            push_name:message.pushName,
            timestamp:message.messageTimestamp,
            chat_avatar:chatAvatar,
            sender_avatar:senderAvatar,
            group_name:groupName,
            channel_name:channelName,
            contact_name:contactName,
            sender_name:contactName,
            owner_name:ownerName,
            quoted,
            reaction:reaction?.text||"",
            reaction_msg_id:reaction?.key?.id||"",
            clientId:clientId,
            direct_path:media?.directPath||null,
            media_url:media?.url||null,
            media_key:media?.mediaKey
                ?Buffer.from(media.mediaKey).toString("base64")
                :null,
            file_enc_sha256:media?.fileEncSha256
                ?Buffer.from(media.fileEncSha256).toString("base64")
                :null,
            file_name:media?.fileName||"",
            newsletter_jid:media?.newsletterJid||null,
            newsletter_name:media?.newsletterName||null,
            invite_expiration:media?.inviteExpiration||null,
            link_url:linkPreview?.url||"",
            link_title:linkPreview?.title||"",
            link_description:linkPreview?.description||"",
            link_image:linkPreview?.image||"",
            link_site_name:linkPreview?.siteName||"",
            link_type:linkPreview?.type||""
        })
    }catch(e){

        console.error(
            "[MSG] record failed",
            key.id,
            e,
            e.message
        )

        return

    }

    if(!saved){

        console.clear()

        return

    }


        msgs.emitMessage(
            session.id,
            saved,
            "message"
        )


    if(isViewOnce)
        return

    if(!media.type)
        return

    const dir=isStatus
        ? STATUS_DIR
        : media.type==="image"
            ? IMAGE_DIR
            : media.type==="video"
                ? VIDEO_DIR
                : media.type==="audio"
                    ? AUDIO_DIR
                    : media.type==="sticker"
                        ? STICKER_DIR
                        : DOC_DIR

    setImmediate(async()=>{

        try{

            const mediaPath=await saveMedia(
                session,
                mediaSnapshot||message,
                media.type,
                dir,
                isStatus?"status":media.type
            )

            if(!mediaPath)
                return

            await run(
                `UPDATE messages SET media_path=? WHERE id=?`,
                [
                    mediaPath,
                    saved.id
                ]
            )

            saved.media_path=mediaPath


            msgs.emitMessage(
                session.id,
                {
                    id:saved.msg_id,
                    media_path:mediaPath,
                    media_type:media.type
                },
                "media-update"
            )

        }catch(e){

            console.error(
                "[MEDIA] failed",
                key.id,
                e.message
            )

        }

    })

}

module.exports={
    handleMessage,
    getText,
    getMessageContent,
    getSavedContactName,
    getContact,
    findContact,
    searchContacts,
    getProfilePictureUrl,
    getChannelMetadata,
    isViewOnceMessage,
    clean,
    unsavedName,
    getGroupMetadata,
    setPendingIds,
    scan,
    saveMedia
}