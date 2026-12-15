import { FirebaseApp } from "@firebase/app";
import {
  getFirestore,
  Firestore,
  Unsubscribe,
  onSnapshot,
  doc,
  Bytes,
  serverTimestamp,
  writeBatch,
  runTransaction,
  Transaction,
  DocumentData,
  DocumentReference,
  SetOptions,
} from "@firebase/firestore";
import { collection } from "firebase/firestore";
import * as Y from "yjs";
import { ObservableV2 } from "lib0/observable";
import * as awarenessProtocol from "y-protocols/awareness";
import { get as getLocal, set as setLocal, del as delLocal } from "idb-keyval";
import { deleteInstance, initiateInstance, refreshPeers } from "./utils";
import { DEFAULT_ICE_SERVERS, WebRtc, type LinkError } from "./webrtc";
import { createGraph } from "./graph";
import { hasPendingStructs } from "./sync";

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

const MAX_SIZE = 800000; // 800KB safety limit (Firestore limit is 1MB)
// A Firestore commit request is capped at 10 MiB; leave room for field names and the main doc.
const MAX_ATOMIC_SAVE_BYTES = 9.5 * 1024 * 1024;

// A transaction or a write batch.
interface SaveWriter {
  set(ref: DocumentReference<DocumentData>, data: DocumentData): unknown;
  set(ref: DocumentReference<DocumentData>, data: DocumentData, options: SetOptions): unknown;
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
export class FireProvider extends ObservableV2<any> {
  readonly doc: Y.Doc;
  awareness: awarenessProtocol.Awareness;
  readonly documentPath: string;
  readonly firebaseApp: FirebaseApp;
  readonly db: Firestore;
  uid: string;
  timeOffset: number = 0; // offset to server time in mili seconds

  clients: string[] = [];
  peersReceivers: Set<string> = new Set([]);
  peersSenders: Set<string> = new Set([]);

  peersRTC: PeersRTC = {
    receivers: {},
    senders: {},
  };

  documentMapper: (bytes: Bytes) => object = (bytes) => ({ content: bytes });

  cache: Uint8Array | null;
  maxCacheUpdates: number = 20;
  cacheUpdateCount: number = 0;
  cacheTimeout: string | number | NodeJS.Timeout;
  maxRTCWait: number = 100;
  firestoreTimeout: string | number | NodeJS.Timeout;
  maxFirestoreWait: number = 3000;
  maxFirestoreDeferral?: number;
  /** When the oldest unsaved local change was queued; null when nothing is queued. */
  firestoreQueuedSince: number | null = null;
  chunkThreshold: number = MAX_SIZE;
  encodingVersion: 1 | 2 = 1;
  iceServers: RTCIceServer[] = DEFAULT_ICE_SERVERS;
  /**
   * Links that died with ERR_ICE_CONNECTION_FAILURE, cumulative across
   * reconnects. Unlike a zombie peer (which never answers), this is a
   * definitive "signaling worked but no ICE path exists" signal.
   */
  iceFailures: number = 0;
  public onLinkError?: (error: LinkError) => void;

  firebaseDataLastUpdatedAt: number = new Date().getTime();

  instanceConnection: ObservableV2<any> = new ObservableV2();
  recreateTimeout: string | number | NodeJS.Timeout;

  private unsubscribeData?: Unsubscribe;
  private unsubscribeMesh?: Unsubscribe;

  get clientTimeOffset() {
    return this.timeOffset;
  }

  ready: boolean = false;
  public onReady: () => void;
  public onDeleted: () => void;
  public onSaving: (status: boolean) => void;

  private _encodeStateAsUpdate(): Uint8Array {
    return this.encodingVersion === 2
      ? Y.encodeStateAsUpdateV2(this.doc)
      : Y.encodeStateAsUpdate(this.doc);
  }

  private _applyUpdate(update: Uint8Array, origin?: any): void {
    if (this.encodingVersion === 2) {
      Y.applyUpdateV2(this.doc, update, origin);
    } else {
      Y.applyUpdate(this.doc, update, origin);
    }
  }

  private _mergeUpdates(updates: Uint8Array[]): Uint8Array {
    return this.encodingVersion === 2
      ? Y.mergeUpdatesV2(updates)
      : Y.mergeUpdates(updates);
  }

  init = async () => {
    this.trackData(); // initiate this before creating instance, so that users with read permissions can also view the document
    try {
      const data = await initiateInstance(this.db, this.documentPath);
      this.instanceConnection.on("closed", this.trackConnections);
      this.instanceConnection.on("link-error", this.handleLinkError);
      this.uid = data.uid;
      this.timeOffset = data.offset;
      this.initiateHandler();
      addEventListener("beforeunload", this.destroy); // destroy instance on window close
    } catch (error) {
      this.consoleHandler("Could not connect to a peer network.");
      this.kill(true); // destroy provider but keep the read-only stream alive
    }
  };

  syncLocal = async () => {
    try {
      const local = await getLocal(this.documentPath);
      if (local) this._applyUpdate(local, { key: "local-sync" });
    } catch (e) {
      this.consoleHandler("get local error", e);
    }
  };

  saveToLocal = async () => {
    try {
      const currentDoc = this._encodeStateAsUpdate();
      setLocal(this.documentPath, currentDoc);
    } catch (e) {
      this.consoleHandler("set local error", e);
    }
  };

  deleteLocal = async () => {
    try {
      delLocal(this.documentPath);
    } catch (e) {
      this.consoleHandler("del local error", e);
    }
  };

  initiateHandler = () => {
    this.consoleHandler("FireProvider initiated!");
    this.awareness.on("update", this.awarenessUpdateHandler);
    // We will track the mesh document on Firestore to
    // keep track of selected peers
    this.trackMesh();
    this.doc.on(this.encodingVersion === 2 ? "updateV2" : "update", this.updateHandler);
    this.syncLocal(); // if there's any data in indexedDb, get and apply
  };

  trackData = () => {
    // Whenever there are changes to the firebase document
    // pull the changes and merge them to the current
    // yjs document
    if (this.unsubscribeData) this.unsubscribeData();
    this.unsubscribeData = onSnapshot(
      doc(this.db, this.documentPath),
      async (docSnapshot) => {
        if (docSnapshot.exists()) {
          const data = docSnapshot.data();
          if (data) {
            this.firebaseDataLastUpdatedAt = new Date().getTime();
            let content: Uint8Array | undefined;

            // A chunked save always writes content: null, so inline content is
            // newer than any chunks (older clients never reset `chunked`).
            if (data.content) {
              content = data.content.toUint8Array();
            } else if (data.chunked) {
              try {
                content = await this.readChunks();
              } catch (error) {
                this.consoleHandler("Error fetching chunks", error);
              }
            }

            if (content) {
              const origin = "origin:firebase/update"; // make sure this does not coincide with UID
              this._applyUpdate(content, origin);
              // The saved state can itself carry a gap (a saver that missed an
              // update); peers may still hold the missing piece.
              if (hasPendingStructs(this.doc)) this.requestResync();
            }
          }
          if (!this.ready) {
            if (this.onReady) {
              this.onReady();
              this.ready = true;
            }
          }
        }
      },
      (error) => {
        this.consoleHandler("Firestore sync error", error);
        if (error.code === "permission-denied") {
          if (this.onDeleted) this.onDeleted();
        }
      }
    );
  };

  trackMesh = () => {
    if (this.unsubscribeMesh) this.unsubscribeMesh();
    this.unsubscribeMesh = onSnapshot(
      collection(this.db, `${this.documentPath}/instances`),
      (snapshot) => {
        this.clients = [];
        snapshot.forEach((doc) => {
          this.clients.push(doc.id);
        });
        const mesh = createGraph(this.clients);

        // a -> b, c; a is the sender and b, c are receivers
        const receivers: string[] = mesh[this.uid]; // this user's receivers
        const senders: string[] = Object.keys(mesh).filter(
          (v, i) => mesh[v] && mesh[v].length && mesh[v].includes(this.uid)
        ); // this user's senders

        this.peersReceivers = this.connectToPeers(
          receivers,
          this.peersReceivers,
          true
        );
        this.peersSenders = this.connectToPeers(
          senders,
          this.peersSenders,
          false
        );
      },
      (error) => {
        this.consoleHandler("Creating peer mesh error", error);
      }
    );
  };

  handleLinkError = (error: LinkError) => {
    if (error.code === "ERR_ICE_CONNECTION_FAILURE") this.iceFailures++;
    if (this.onLinkError) this.onLinkError(error);
  };

  /**
   * Replace the ICE servers used for peer links (e.g. add TURN once a
   * STUN-only mesh has proven unreachable). Existing links keep their
   * RTCPeerConnection config, so by default the mesh is rebuilt through
   * reconnect(), which re-creates this instance and every link.
   */
  setIceServers = (iceServers: RTCIceServer[], reconnect: boolean = true) => {
    this.iceServers = iceServers && iceServers.length ? iceServers : DEFAULT_ICE_SERVERS;
    if (reconnect) this.reconnect();
  };

  /** Ask every connected peer to reconcile state vectors with us. */
  requestResync = () => {
    const links = [
      ...Object.values(this.peersRTC.receivers ?? {}),
      ...Object.values(this.peersRTC.senders ?? {}),
    ];
    links.forEach((link) => link.sendSyncStep1());
  };

  reconnect = () => {
    if (this.recreateTimeout) clearTimeout(this.recreateTimeout);
    this.recreateTimeout = setTimeout(async () => {
      this.consoleHandler("triggering reconnect", this.uid);
      this.destroy();
      this.init();
    }, 200);
  };

  trackConnections = async () => {
    const clients = this.clients.length;
    let connected = 0;
    Object.values(this.peersRTC.receivers).forEach((receiver) => {
      if (receiver.connection !== "closed") connected++;
    });
    Object.values(this.peersRTC.senders).forEach((sender) => {
      if (sender.connection !== "closed") connected++;
    });
    if (clients > 1 && connected <= 0) {
      // we have lost connection with all peers
      // trigger re-generation of the graph/mesh
      this.reconnect();
    }
  };

  connectToPeers = (
    newPeers: string[],
    oldPeers: Set<string>,
    isCaller: boolean
  ) => {
    if (!newPeers) return new Set([]);
    // We must:
    // 1. remove obselete peers
    // 2. add new peers
    // 3. no change to same peers
    const getNewPeers = refreshPeers(newPeers, oldPeers);
    const peersType = isCaller ? "receivers" : "senders";
    if (!this.peersRTC[peersType]) this.peersRTC[peersType] = {};
    if (getNewPeers.obselete && getNewPeers.obselete.length) {
      // Old peers, remove them
      getNewPeers.obselete.forEach(async (peerUid) => {
        if (this.peersRTC[peersType][peerUid]) {
          await this.peersRTC[peersType][peerUid].destroy();
          delete this.peersRTC[peersType][peerUid];
        }
      });
    }
    if (getNewPeers.new && getNewPeers.new.length) {
      // New peers, initiate new connection to them
      getNewPeers.new.forEach(async (peerUid) => {
        if (this.peersRTC[peersType][peerUid]) {
          await this.peersRTC[peersType][peerUid].destroy();
          delete this.peersRTC[peersType][peerUid];
        }
        this.peersRTC[peersType][peerUid] = new WebRtc({
          firebaseApp: this.firebaseApp,
          ydoc: this.doc,
          awareness: this.awareness,
          instanceConnection: this.instanceConnection,
          documentPath: this.documentPath,
          uid: this.uid,
          peerUid,
          isCaller,
          encodingVersion: this.encodingVersion,
          iceServers: this.iceServers,
        });
      });
    }
    return new Set(newPeers);
  };

  sendDataToPeers = ({
    from,
    message,
    data,
  }: {
    from: unknown;
    message: unknown;
    data: Uint8Array | null;
  }) => {
    if (this.peersRTC) {
      if (this.peersRTC.receivers) {
        Object.keys(this.peersRTC.receivers).forEach((receiver) => {
          if (receiver !== from) {
            const rtc = this.peersRTC.receivers[receiver];
            rtc.sendData({ message, data });
          }
        });
      }
      if (this.peersRTC.senders) {
        Object.keys(this.peersRTC.senders).forEach((sender) => {
          if (sender !== from) {
            const rtc = this.peersRTC.senders[sender];
            rtc.sendData({ message, data });
          }
        });
      }
    }
  };

  // Reads main and its chunks in one transaction so they come from the same save;
  // a save landing between the snapshot and a separate chunk query mixes generations.
  readChunks = async (): Promise<Uint8Array | undefined> => {
    return runTransaction(this.db, (tx) => this._readSaved(tx));
  };

  private _readSaved = async (tx: Transaction): Promise<Uint8Array | undefined> => {
    const mainRef = doc(this.db, this.documentPath);
    const chunksCollectionRef = collection(this.db, this.documentPath, "yfire_chunks");
    const main = await tx.get(mainRef);
    const data = main.data();
    if (!data) return undefined;
    if (data.content) return data.content.toUint8Array() as Uint8Array;
    if (!data.chunked) return undefined;

    const chunkCount = data.chunkCount;
    if (typeof chunkCount !== "number" || !Number.isInteger(chunkCount) || chunkCount < 1) {
      throw new Error(`Invalid chunkCount: ${chunkCount}`);
    }
    // Chunks beyond chunkCount are left over from an earlier, larger save.
    const chunkSnaps = await Promise.all(
      Array.from({ length: chunkCount }, (_, i) => tx.get(doc(chunksCollectionRef, i.toString())))
    );
    const chunks = chunkSnaps.map((snap, i) => {
      const chunkContent = snap.data()?.content;
      if (!chunkContent) throw new Error(`Missing chunk ${i} of ${chunkCount}`);
      return chunkContent.toUint8Array() as Uint8Array;
    });

    const totalLength = chunks.reduce((acc, chunk) => acc + chunk.length, 0);
    const content = new Uint8Array(totalLength);
    let offset = 0;
    for (const chunk of chunks) {
      content.set(chunk, offset);
      offset += chunk.length;
    }
    return content;
  };

  // Chunks and main go in one commit: written separately, concurrent saves
  // interleave and leave chunks from different saves that no longer decode.
  private _stageSave = (writer: SaveWriter, content: Uint8Array): void => {
    const ref = doc(this.db, this.documentPath);
    if (content.length > this.chunkThreshold) {
      if (content.length > MAX_ATOMIC_SAVE_BYTES) {
        throw new Error(
          `State of ${content.length} bytes exceeds the ${MAX_ATOMIC_SAVE_BYTES} bytes a single Firestore commit can carry`
        );
      }
      const chunkCount = Math.ceil(content.length / this.chunkThreshold);
      const chunksCollectionRef = collection(this.db, this.documentPath, "yfire_chunks");
      for (let i = 0; i < chunkCount; i++) {
        const start = i * this.chunkThreshold;
        const end = start + this.chunkThreshold;
        writer.set(doc(chunksCollectionRef, i.toString()), {
          content: Bytes.fromUint8Array(content.slice(start, end)),
          index: i,
        });
      }
      writer.set(
        ref,
        {
          chunked: true,
          chunkCount: chunkCount,
          updatedAt: serverTimestamp(),
          content: null, // Clear main content
        },
        { merge: true }
      );
    } else {
      // Stale chunks are left in place; the loader ignores them once
      // inline content is present.
      writer.set(
        ref,
        { ...this.documentMapper(Bytes.fromUint8Array(content)), chunked: false },
        { merge: true }
      );
    }
  };

  saveToFirestore = async () => {
    // This save captures every change queued so far (the state is encoded below).
    this.firestoreQueuedSince = null;
    try {
      const batch = writeBatch(this.db);
      this._stageSave(batch, this._encodeStateAsUpdate());
      await batch.commit();
      this.deleteLocal(); // We have successfully saved to Firestore, empty indexedDb for now
    } catch (error) {
      this.consoleHandler("error saving to firestore", error);
    } finally {
      if (this.onSaving) this.onSaving(false);
    }
  };

  /**
   * Merges the saved state into this doc and saves the result in one transaction.
   * saveToFirestore replaces the saved state with this doc's, which drops a peer's
   * save this client has not received (e.g. while its snapshot listener is down);
   * here a save landing after the read makes Firestore rerun with it instead.
   * Unlike saveToFirestore, a failure is thrown.
   */
  mergeAndSave = async (): Promise<void> => {
    if (this.firestoreTimeout) clearTimeout(this.firestoreTimeout);
    this.firestoreQueuedSince = null;
    await runTransaction(this.db, async (tx) => {
      const saved = await this._readSaved(tx);
      // Applying the same state again on a rerun is a no-op.
      if (saved) this._applyUpdate(saved, "origin:firebase/update");
      this._stageSave(tx, this._encodeStateAsUpdate());
    });
    if (hasPendingStructs(this.doc)) this.requestResync();
    this.deleteLocal();
  };

  sendToFirestoreQueue = () => {
    // if cache settles down, save document to firebase
    if (this.firestoreTimeout) clearTimeout(this.firestoreTimeout); // kill other save processes first
    if (this.onSaving) this.onSaving(true);
    if (this.firestoreQueuedSince === null) this.firestoreQueuedSince = Date.now();
    this.firestoreTimeout = setTimeout(() => {
      const now = Date.now();
      // With several active editors someone saves every few seconds, so
      // yielding alone can starve this client's save until the tab closes,
      // taking its updates with it.
      const deferral = this.maxFirestoreDeferral ?? this.maxFirestoreWait * 4;
      if (
        now - this.firebaseDataLastUpdatedAt > this.maxFirestoreWait ||
        now - (this.firestoreQueuedSince ?? now) >= deferral
      ) {
        this.saveToFirestore();
      } else {
        // A peer recently saved to firebase, let's wait a bit
        this.sendToFirestoreQueue();
      }
    }, this.maxFirestoreWait);
  };

  sendCache = (from: string) => {
    this.sendDataToPeers({
      from,
      message: null,
      data: this.cache,
    });
    this.cache = null;
    this.cacheUpdateCount = 0;
    this.sendToFirestoreQueue(); // save to firestore
  };

  sendToQueue = ({ from, update }: { from: unknown; update: Uint8Array }) => {
    if (from === this.uid) {
      // this update was from this user
      if (this.cacheTimeout) clearTimeout(this.cacheTimeout);

      this.cache = this.cache ? this._mergeUpdates([this.cache, update]) : update;
      this.cacheUpdateCount++;

      if (this.cacheUpdateCount >= this.maxCacheUpdates) {
        // if the cache was already merged 20 times (this.maxCacheUpdates), send
        // the updates in cache to the peers
        this.sendCache(from);
      } else {
        // Wait to see if the user make other changes
        // if the user does not make changes for the next 500ms
        // send updates in cache to the peers
        this.cacheTimeout = setTimeout(() => {
          this.sendCache(from);
        }, this.maxRTCWait);
      }
    } else {
      // this update was from a peer, not this user
      this.sendDataToPeers({
        from,
        message: null,
        data: update,
      });
    }
  };

  updateHandler = (update: Uint8Array, origin: any) => {
    // Origin can be of the following types
    // 1. User typed something -> origin: object
    // 2. User loaded something from local store -> origin: object
    // 3. User received update from a peer -> origin: string = peer uid
    // 4. User received update from Firestore -> origin: string = 'origin:firebase/update'
    // 5. Update triggered because user applied updates from the above sources -> origin: string = uid

    if (origin !== this.uid) {
      // We will not allow no. 5. to propagate any further

      // Apply updates received from no. 1 to 4. -> triggers no. 5
      this._applyUpdate(update, this.uid); // the third parameter sets the transaction-origin

      // Convert no. 1 and 2 to uid, because we want these to eventually trigger 'save' to Firestore
      // sendToQueue method will either:
      // 1. save origin:uid to Firestore (and send to peers through WebRtc)
      // 2. send updates from other origins through WebRtc only
      this.sendToQueue({
        from: typeof origin === "string" ? origin : this.uid,
        update,
      });

      this.saveToLocal(); // save data to local indexedDb
    }
  };

  awarenessUpdateHandler = (
    {
      added,
      updated,
      removed,
    }: { added: number[]; updated: number[]; removed: number[] },
    origin: unknown
  ) => {
    const changedClients = added.concat(updated).concat(removed);
    this.sendDataToPeers({
      from: origin !== "local" ? origin : this.uid,
      message: "awareness",
      data: awarenessProtocol.encodeAwarenessUpdate(
        this.awareness,
        changedClients
      ),
    });
  };

  consoleHandler = (message: any, data: any = null) => {
    console.log(
      "Provider:",
      this.documentPath,
      `this client: ${this.uid}`,
      message,
      data
    );
  };

  // use destroy directly if you don't need arguements
  // otherwise use kill
  destroy = () => {
    // we have to create a separate function here
    // because beforeunload only takes this.destroy
    // and not this.destroy() or with this.destroy(args)
    this.kill();
  };

  kill = (keepReadOnly: boolean = false) => {
    this.instanceConnection.destroy();
    removeEventListener("beforeunload", this.destroy);
    if (this.recreateTimeout) clearTimeout(this.recreateTimeout);
    if (this.cacheTimeout) clearTimeout(this.cacheTimeout);
    if (this.firestoreTimeout) clearTimeout(this.firestoreTimeout);
    this.doc.off(this.encodingVersion === 2 ? "updateV2" : "update", this.updateHandler);
    this.awareness.off("update", this.awarenessUpdateHandler);
    deleteInstance(this.db, this.documentPath, this.uid);
    if (this.unsubscribeData && !keepReadOnly) {
      this.unsubscribeData();
      delete this.unsubscribeData;
    }
    if (this.unsubscribeMesh) {
      this.unsubscribeMesh();
      delete this.unsubscribeMesh;
    }
    if (this.peersRTC) {
      if (this.peersRTC.receivers) {
        Object.values(this.peersRTC.receivers).forEach((receiver) =>
          receiver.destroy()
        );
      }
      if (this.peersRTC.senders) {
        Object.values(this.peersRTC.senders).forEach((sender) =>
          sender.destroy()
        );
      }
    }
    this.ready = false;
    super.destroy();
  };

  constructor({
    firebaseApp,
    ydoc,
    path,
    docMapper,
    maxUpdatesThreshold,
    maxWaitTime,
    maxWaitFirestoreTime,
    maxFirestoreDeferral,
    chunkThreshold,
    encodingVersion,
    iceServers,
  }: Parameters) {
    super();

    // Initializing values
    this.firebaseApp = firebaseApp;
    this.db = getFirestore(this.firebaseApp);
    this.doc = ydoc;
    this.documentPath = path;
    if (docMapper) this.documentMapper = docMapper;
    if (maxUpdatesThreshold) this.maxCacheUpdates = maxUpdatesThreshold;
    if (maxWaitTime) this.maxRTCWait = maxWaitTime;
    if (maxWaitFirestoreTime) this.maxFirestoreWait = maxWaitFirestoreTime;
    if (maxFirestoreDeferral) this.maxFirestoreDeferral = maxFirestoreDeferral;
    if (chunkThreshold) this.chunkThreshold = chunkThreshold;
    if (encodingVersion) this.encodingVersion = encodingVersion;
    if (iceServers && iceServers.length) this.iceServers = iceServers;
    this.awareness = new awarenessProtocol.Awareness(this.doc);

    // Initialize the provider
    const init = this.init();
  }
}
