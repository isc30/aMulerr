declare module '#/amule-ec-node/AmuleClient.mjs' {
    export type AmuleTagTree = {
        EC_TAG_STATS_ED2K_USERS: number
        EC_TAG_STATS_KAD_USERS: number
        EC_TAG_CONNSTATE: {
            EC_TAG_ED2K_ID: number
            EC_TAG_CLIENT_ID: number
            EC_TAG_KAD_ID: string
        }
    }

    export interface AmuleClientOptions {
        requestTimeout?: number
        autoReconnect?: boolean
        encryption?: 'require' | 'prefer' | 'off'
        allowLegacyAuth?: boolean | string[]
        offeredCapabilities?: string[]
    }

    export interface SharedFile {
        ecid?: number
        fileName?: string
        rawFileName?: string
        fileHash?: string
        fileSize?: number
        transferred?: number
        transferredTotal?: number
        reqCount?: number
        reqCountTotal?: number
        acceptedCount?: number
        acceptedCountTotal?: number
        priority?: number
        path?: string
        completeSources?: number
        onQueue?: number
        ed2kLink?: string
        comment?: string
        rating?: number
        raw?: AmuleTagTree
    }

    export interface DownloadItem {
        ecid?: number
        fileName: string
        fileHash: string
        fileSize: number
        ed2kLink?: string
        fileSizeDownloaded?: number
        speed?: number
        rating?: number
        status?: number
        sourceCount?: number
        sourceCountNotCurrent?: number
        sourceCountXfer?: number
        sourceCountA4AF?: number
        lastSeenComplete?: number
        lastReceived?: number
        downloadActiveTime?: number
        category?: number
        progress?: string
        raw?: AmuleTagTree
    }

    export interface AmuleClientPeer {
        ecid?: number
        userName?: string
        software?: string
        fileHash?: string
        [key: string]: unknown
    }

    export interface SearchResults {
        resultsLength: number
        results: DownloadItem[]
    }

    export interface Category {
        id: number
        title: string
        path: string
        comment: string
        color: number
        priority: number
    }

    export interface CategoryCreateResult {
        success: boolean
        categoryId: number | null
    }

    export interface RenameResult {
        success: boolean
        error?: string
    }

    export interface ConnectionPreferences {
        slotAllocation?: number
        maxDownload?: number
        maxUpload?: number
        dlCapacity?: number
        ulCapacity?: number
        tcpPort?: number
        udpPort?: number
        udpDisabled?: boolean
        maxConnections?: number
        autoConnect?: boolean
        ed2kEnabled?: boolean
        kadEnabled?: boolean
    }

    export interface UpdateSnapshot {
        downloads: DownloadItem[]
        sharedFiles: SharedFile[]
        clients: AmuleClientPeer[]
    }

    export default class AmuleClient {
        constructor(host: string, port: number, password: string, options?: AmuleClientOptions)

        connect(): Promise<void>
        close(): void

        getConnectionState(): Promise<AmuleTagTree>
        getStats(): Promise<AmuleTagTree>
        getStatsTree(): Promise<AmuleTagTree>
        getServerInfo(): Promise<AmuleTagTree>
        getLog(): Promise<AmuleTagTree>
        getDebugLog(): Promise<AmuleTagTree>
        getServerList(): Promise<AmuleTagTree>
        getUploadingQueue(): Promise<AmuleTagTree>

        removeServer(ip: string, port: number): Promise<boolean>
        connectServer(ip: string, port: number): Promise<boolean>
        disconnectServer(ip: string, port: number): Promise<boolean>

        getSharedFiles(): Promise<SharedFile[]>
        clearCompleted(ecids?: number[]): Promise<{ opcode: number; cleared: number[] }>
        refreshSharedFiles(): Promise<boolean>
        getDownloadQueue(): Promise<DownloadItem[]>
        getUpdate(): Promise<UpdateSnapshot>

        getSearchResults(): Promise<SearchResults>
        searchAndWaitResults(opts: { query: string, network: 'global' | 'local' | 'kad' | number, timeoutMs?: number, extension?: string }): Promise<SearchResults | null>
        downloadSearchResult(fileHash: string, categoryId?: number): Promise<boolean>
        cancelDownload(fileHash: string): Promise<boolean>
        addEd2kLink(link: string, categoryId?: number): Promise<boolean>
        pauseDownload(fileHash: string): Promise<boolean>
        resumeDownload(fileHash: string): Promise<boolean>

        getCategories(): Promise<Category[]>
        createCategory(title: string, path?: string, comment?: string, color?: number, priority?: number): Promise<CategoryCreateResult>
        updateCategory(categoryId: number, title: string, path?: string, comment?: string, color?: number, priority?: number): Promise<boolean>
        deleteCategory(categoryId: number): Promise<boolean>
        setFileCategory(fileHash: string, categoryId: number): Promise<boolean>

        renameFile(fileHash: string, newName: string): Promise<RenameResult>
        setFileRatingComment(fileHash: string, comment: string, rating: number): Promise<boolean>

        getConnectionPreferences(): Promise<ConnectionPreferences>
        setConnectionPreferences(prefs: Partial<ConnectionPreferences>): Promise<boolean>

        buildTagTree(tags: unknown[]): AmuleTagTree
        parseCategories(tags: unknown[]): Category[]
    }
}


declare module '#/amule-ec-node/ECSrp.mjs' {
    export const N: bigint
    export const g: bigint
    export const k: bigint
    export const PAD_LEN: number
    export const SALT_LEN: number
    export const PROOF_LEN: number
    export const PROFILE: Buffer
    export const SCRYPT: { N: number; r: number; p: number; dkLen: number }
    export const CREDENTIAL: Readonly<{ PASSWORD: number; API_TOKEN: number; WEB_TOKEN: number }>
    export function pad(value: bigint): Buffer
    export function toBigInt(buf: Buffer): bigint
    export function modPow(base: bigint, exponent: bigint, modulus: bigint): bigint
    export function sha256(...parts: Buffer[]): Buffer
    export function hmac(key: Buffer, ...parts: Buffer[]): Buffer
    export function passwordSeed(password: string): Buffer
    export function tokenSeed(tokenHex: string): Buffer
    export function deriveX(seed: Buffer, salt: Buffer): bigint
    export function verifier(seed: Buffer, salt: Buffer): bigint
    export function proofContext(opts: {
        credential: number
        salt: Buffer
        transcript: Buffer
        A: bigint
        B: bigint
    }): Buffer
    export function createClientSession(): { a: bigint; A: bigint }
    export function clientProof(opts: {
        a: bigint
        A: bigint
        B: Buffer
        seed: Buffer
        salt: Buffer
        credential: number
        transcript: Buffer
    }): { K: Buffer; M1: Buffer; M2: Buffer }
}

declare module '#/amule-ec-node/ECCrypt.mjs' {
    export const CIPHER: Readonly<{ NONE: number; AES128_GCM: number; CHACHA20_POLY1305: number }>
    export const OFFERED_CIPHERS: readonly number[]
    export const NONCE_TAG_LEN: number
    export const AEAD_TAG_LEN: number
    export const X25519_KEY_LEN: number
    export const CONFIRM_TAG_LEN: number
    export function generateKeyPair(): { privateKey: object; publicKey: Buffer }
    export function agree(privateKey: object, peerPublicKey: Buffer): Buffer
    export function hkdf(ikm: Buffer, salt: Buffer, info: Buffer | string, length: number): Buffer
    export function buildTranscript(
        offered: readonly number[],
        chosenCipher: number,
        clientNonce: Buffer,
        serverNonce: Buffer,
        clientPub: Buffer,
        serverPub: Buffer,
    ): Buffer
    export function confirmTag(credential: Buffer, transcript: Buffer, label: string): Buffer
    export function constantTimeEquals(a: Buffer | undefined, b: Buffer | undefined): boolean
    export class Session {
        ready: boolean
        txEnabled: boolean
        armAfterWrite: boolean
        rxStrict: boolean
        cipher: number
        name?: string
        install(opts: {
            shared: Buffer
            cipher: number
            clientNonce: Buffer
            serverNonce: Buffer
            transcript: Buffer
        }): void
        armAfterNextWrite(): void
        writeDone(): void
        reset(): void
        seal(plaintext: Buffer): Buffer
        open(sealed: Buffer): Buffer
    }
}

declare module '#/amule-ec-node/ECDefs.mjs' {
    export const EC_TAGCOUNT_SENTINEL: number
    export const PROTOCOL_VERSION: Record<string, number>
    export const EC_FLAGS: Record<string, number>
    export const EC_OPCODES: Record<string, number>
    export const EC_TAGS: Record<string, number>
    export const EC_DETAIL_LEVEL: Record<string, number>
    export const EC_SEARCH_TYPE: Record<string, number>
    export const EC_VALUE_TYPE: Record<string, number>
    export const EC_PREFS: Record<string, number>
    export const EC_TAG_TYPES: Record<string, number>
    export const EC_SOURCE_FROM: Record<string, number>
    export const EC_DOWNLOAD_STATE: Record<string, number>
    export const EC_UPLOAD_STATE: Record<string, number>
}

declare module '#/amule-ec-node/ECProtocol.mjs' {
    export default class ECProtocol {
        host: string
        port: number
        password: string
        srpAuthenticated: boolean | null
        readonly encryptionState: { encrypted: boolean; cipher: number; cipherName: string | null }
        constructor(
            host?: string,
            port?: number,
            password?: string,
            options?: {
                requestTimeout?: number
                autoReconnect?: boolean
                encryption?: 'require' | 'prefer' | 'off'
                allowLegacyAuth?: boolean | string[]
                offeredCapabilities?: string[]
            },
        )
        connect(): Promise<void>
        authenticate(): Promise<void>
        close(): void
        sendPacket(opcode: number, tags?: Buffer[]): Promise<{
            flags: number
            payloadLength: number
            opcode: number
            opcodeStr: string
            tagCount: number
            tags: Array<{
                tagId: number
                tagIdStr: string
                tagType: number
                tagTypeStr: string
                tagLen: number
                value: Buffer
                humanValue: unknown
                children: unknown[]
            }>
        }>
        readTag(buffer: Buffer, offset: number, largeCount?: boolean): {
            tag: {
                tagId: number
                tagIdStr: string
                tagType: number
                tagTypeStr: string
                tagLen: number
                value: Buffer
                humanValue: unknown
                children: unknown[]
            }
            newOffset: number
        }
    }
}
