/** WebSocket のルーム（今いる人どうしのリアルタイムの中継。中身は保存されない）。 */
import { YoyouError } from "./errors.ts";
import { trusted } from "./json.ts";
import type { JsonObject, JsonValue } from "./json.ts";
import { LiveSocket, socketError } from "./live.ts";
import type { Transport } from "./transport.ts";
import { assertName, segment } from "./util.ts";

export interface Peer {
  /** 接続ごとの値（同じ人でもタブごとに違う）。 */
  readonly id: string;
  readonly displayName: string | null;
  /** public のサイトでは自分以外は null。 */
  readonly email: string | null;
}

export interface Welcome {
  readonly self: Peer;
  /** 自分以外の参加者。 */
  readonly peers: readonly Peer[];
  /** 送れるか（ログインしていれば true。public のサイトの匿名は受け取るだけ）。 */
  readonly canSend: boolean;
}

export interface RoomHandlers<D = JsonValue> {
  /** 繋がった（繋ぎ直した）とき。参加者の一覧はここで描き直す。 */
  readonly onWelcome?: (welcome: Welcome) => void;
  readonly onJoin?: (peer: Peer) => void;
  readonly onLeave?: (peer: Peer) => void;
  readonly onMessage?: (data: D, from: Peer) => void;
  /** 接続が切れた（自動で繋ぎ直す。繋ぎ直したら onWelcome が来る）。 */
  readonly onDisconnect?: () => void;
  /**
   * サーバーからのエラー（送れない・形が違う・送りすぎ）や、続けられない失敗
   * （サイトが読めない・満員。もう繋ぎ直さない）。
   */
  readonly onError?: (error: YoyouError) => void;
}

export interface Room<D = JsonValue> {
  readonly name: string;
  /** 自分。繋がるまでは null。 */
  readonly self: Peer | null;
  /** 自分以外の参加者。 */
  readonly peers: readonly Peer[];
  readonly canSend: boolean;
  readonly connected: boolean;
  /** 自分以外の全員に送る。繋がっていなければ送らずに false。 */
  readonly send: (data: D) => boolean;
  /** 1 人に送る。繋がっていなければ送らずに false。 */
  readonly sendTo: (peerId: string, data: D) => boolean;
  /** 抜ける（もう繋ぎ直さない）。 */
  readonly close: () => void;
}

export interface Rooms {
  readonly join: <D = JsonValue>(
    name: string,
    handlers?: RoomHandlers<D>
  ) => Room<D>;
}

interface RoomState {
  self: Peer | null;
  peers: readonly Peer[];
  canSend: boolean;
  connected: boolean;
}

const without = (peers: readonly Peer[], peer: Peer): readonly Peer[] =>
  peers.filter((other) => other.id !== peer.id);

const welcome = (
  state: RoomState,
  message: JsonObject,
  handlers: RoomHandlers<never>
): void => {
  const info: Welcome = {
    canSend: message.canSend === true,
    peers: trusted<readonly Peer[]>(message.peers),
    self: trusted<Peer>(message.self),
  };

  state.self = info.self;
  state.peers = info.peers;
  state.canSend = info.canSend;
  state.connected = true;
  handlers.onWelcome?.(info);
};

const addPeer = (
  state: RoomState,
  peer: Peer,
  onJoin: ((peer: Peer) => void) | undefined
): void => {
  state.peers = [...without(state.peers, peer), peer];
  onJoin?.(peer);
};

const removePeer = (
  state: RoomState,
  peer: Peer,
  onLeave: ((peer: Peer) => void) | undefined
): void => {
  state.peers = without(state.peers, peer);
  onLeave?.(peer);
};

/** 届いたメッセージで参加者の一覧を保ち、handler に振り分ける。 */
const dispatch = <D>(
  state: RoomState,
  type: string,
  message: JsonObject,
  handlers: RoomHandlers<D>
): void => {
  switch (type) {
    case "welcome": {
      welcome(state, message, handlers);
      break;
    }

    case "join": {
      addPeer(state, trusted<Peer>(message.peer), handlers.onJoin);
      break;
    }

    case "leave": {
      removePeer(state, trusted<Peer>(message.peer), handlers.onLeave);
      break;
    }

    case "message": {
      handlers.onMessage?.(
        trusted<D>(message.data),
        trusted<Peer>(message.from)
      );
      break;
    }

    case "error": {
      handlers.onError?.(socketError(message));
      break;
    }

    default: {
      break;
    }
  }
};

/**
 * ルームに繋がらなかったときの確かめ方。WebSocket でない GET はサイトを読めれば 400（BadRequest）、
 * 読めなければ 404 になるので、400 は「繋がるはず」とみなす。
 */
const probeRoom = async (transport: Transport, path: string): Promise<void> => {
  try {
    await transport.send(path);
  } catch (error) {
    if (!(error instanceof YoyouError && error.status === 400)) {
      throw error;
    }
  }
};

const join = <D>(
  transport: Transport,
  name: string,
  handlers: RoomHandlers<D>
): Room<D> => {
  assertName(name, "ルーム名");

  const path = `/rooms/${segment(name)}`;

  const state: RoomState = {
    canSend: false,
    connected: false,
    peers: [],
    self: null,
  };

  const live = new LiveSocket({
    onDisconnect: () => {
      state.connected = false;
      handlers.onDisconnect?.();
    },
    onError: handlers.onError,
    onMessage: (type, message) => {
      dispatch(state, type, message, handlers);
    },
    open: () => transport.openSocket(path),
    probe: async () => {
      await probeRoom(transport, path);
    },
  });

  return {
    get canSend() {
      return state.canSend;
    },
    close: () => {
      state.connected = false;
      live.close();
    },
    get connected() {
      return state.connected;
    },
    name,
    get peers() {
      return state.peers;
    },
    get self() {
      return state.self;
    },
    send: (data) => live.send(JSON.stringify({ data, type: "message" })),
    sendTo: (peerId, data) =>
      live.send(JSON.stringify({ data, to: peerId, type: "message" })),
  };
};

export const createRooms = (transport: Transport): Rooms => ({
  join: (name, handlers = {}) => join(transport, name, handlers),
});
