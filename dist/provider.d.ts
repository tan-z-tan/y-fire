/// <reference types="node" />
import { FirebaseApp } from "@firebase/app";
import { Firestore, Bytes } from "@firebase/firestore";
import * as Y from "yjs";
import { ObservableV2 } from "lib0/observable";
import * as awarenessProtocol from "y-protocols/awareness";
import { WebRtc, type LinkError } from "./webrtc";
export interface Parameters {
    firebaseApp: FirebaseApp;
    ydoc: Y.Doc;
    path: string;
    docMapper?: (bytes: Bytes) => object;
    maxUpdatesThreshold?: number;
    maxWaitTime?: number;
    maxWaitFirestoreTime?: number;
    /**
     * Upper bound (ms) on how long a save may keep yielding to peers that
     * saved recently. Defaults to 4x maxWaitFirestoreTime.
     */
    maxFirestoreDeferral?: number;
    chunkThreshold?: number;
    encodingVersion?: 1 | 2;
    /** ICE servers for every peer link. Defaults to public Google STUN (no TURN). */
    iceServers?: RTCIceServer[];
}
interface PeersRTC {
    receivers: {
        [key: string]: WebRtc;
    };
    senders: {
        [key: string]: WebRtc;
    };
}
/**
 * FireProvider class that handles firestore data sync and awareness
 * based on webRTC.
 * @param firebaseApp Firestore instance
 * @param ydoc ydoc
 * @param path path to the firestore document (ex. collection/documentuid)
 * @param maxUpdatesThreshold maximum number of updates to wait for before sending updates to peers
 * @param maxWaitTime maximum miliseconds to wait before sending updates to peers
 * @param maxWaitFirestoreTime miliseconds to wait before syncing this client's update to firestore
 */
export declare class FireProvider extends ObservableV2<any> {
    readonly doc: Y.Doc;
    awareness: awarenessProtocol.Awareness;
    readonly documentPath: string;
    readonly firebaseApp: FirebaseApp;
    readonly db: Firestore;
    uid: string;
    timeOffset: number;
    clients: string[];
    peersReceivers: Set<string>;
    peersSenders: Set<string>;
    peersRTC: PeersRTC;
    documentMapper: (bytes: Bytes) => object;
    cache: Uint8Array | null;
    maxCacheUpdates: number;
    cacheUpdateCount: number;
    cacheTimeout: string | number | NodeJS.Timeout;
    maxRTCWait: number;
    firestoreTimeout: string | number | NodeJS.Timeout;
    maxFirestoreWait: number;
    maxFirestoreDeferral?: number;
    /** When the oldest unsaved local change was queued; null when nothing is queued. */
    firestoreQueuedSince: number | null;
    chunkThreshold: number;
    encodingVersion: 1 | 2;
    iceServers: RTCIceServer[];
    /**
     * Links that died with ERR_ICE_CONNECTION_FAILURE, cumulative across
     * reconnects. Unlike a zombie peer (which never answers), this is a
     * definitive "signaling worked but no ICE path exists" signal.
     */
    iceFailures: number;
    onLinkError?: (error: LinkError) => void;
    firebaseDataLastUpdatedAt: number;
    instanceConnection: ObservableV2<any>;
    recreateTimeout: string | number | NodeJS.Timeout;
    private unsubscribeData?;
    private unsubscribeMesh?;
    get clientTimeOffset(): number;
    ready: boolean;
    onReady: () => void;
    onDeleted: () => void;
    onSaving: (status: boolean) => void;
    private _encodeStateAsUpdate;
    private _applyUpdate;
    private _mergeUpdates;
    init: () => Promise<void>;
    syncLocal: () => Promise<void>;
    saveToLocal: () => Promise<void>;
    deleteLocal: () => Promise<void>;
    initiateHandler: () => void;
    trackData: () => void;
    trackMesh: () => void;
    handleLinkError: (error: LinkError) => void;
    /**
     * Replace the ICE servers used for peer links (e.g. add TURN once a
     * STUN-only mesh has proven unreachable). Existing links keep their
     * RTCPeerConnection config, so by default the mesh is rebuilt through
     * reconnect(), which re-creates this instance and every link.
     */
    setIceServers: (iceServers: RTCIceServer[], reconnect?: boolean) => void;
    /** Ask every connected peer to reconcile state vectors with us. */
    requestResync: () => void;
    reconnect: () => void;
    trackConnections: () => Promise<void>;
    connectToPeers: (newPeers: string[], oldPeers: Set<string>, isCaller: boolean) => Set<any>;
    sendDataToPeers: ({ from, message, data, }: {
        from: unknown;
        message: unknown;
        data: Uint8Array | null;
    }) => void;
    readChunks: () => Promise<Uint8Array | undefined>;
    private _readSaved;
    private _stageSave;
    saveToFirestore: () => Promise<void>;
    /**
     * Merges the saved state into this doc and saves the result in one transaction.
     * saveToFirestore replaces the saved state with this doc's, which drops a peer's
     * save this client has not received (e.g. while its snapshot listener is down);
     * here a save landing after the read makes Firestore rerun with it instead.
     * Unlike saveToFirestore, a failure is thrown.
     */
    mergeAndSave: () => Promise<void>;
    sendToFirestoreQueue: () => void;
    sendCache: (from: string) => void;
    sendToQueue: ({ from, update }: {
        from: unknown;
        update: Uint8Array;
    }) => void;
    updateHandler: (update: Uint8Array, origin: any) => void;
    awarenessUpdateHandler: ({ added, updated, removed, }: {
        added: number[];
        updated: number[];
        removed: number[];
    }, origin: unknown) => void;
    consoleHandler: (message: any, data?: any) => void;
    destroy: () => void;
    kill: (keepReadOnly?: boolean) => void;
    constructor({ firebaseApp, ydoc, path, docMapper, maxUpdatesThreshold, maxWaitTime, maxWaitFirestoreTime, maxFirestoreDeferral, chunkThreshold, encodingVersion, iceServers, }: Parameters);
}
export {};
//# sourceMappingURL=provider.d.ts.map