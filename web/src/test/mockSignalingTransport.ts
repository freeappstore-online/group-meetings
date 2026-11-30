import type { RoomPeer } from "@freeappstore/sdk";
import type {
  SignalEnvelope,
  SignalingConnectionState,
  SignalingFailureKind,
  SignalingTransport,
} from "../lib/signaling";

/**
 * In-memory signaling transport for Vitest. Connected transports deliver
 * envelopes synchronously, which keeps multi-manager tests deterministic.
 */
export class MockSignalingTransport implements SignalingTransport {
  readonly sent: SignalEnvelope[] = [];
  state: SignalingConnectionState = "open";
  failureKind: SignalingFailureKind | null = null;
  closed = false;
  private readonly peers = new Set<MockSignalingTransport>();
  private readonly envelopeListeners = new Set<(envelope: SignalEnvelope) => void>();
  private readonly peerListeners = new Set<(peers: RoomPeer[]) => void>();
  private readonly stateListeners = new Set<(state: SignalingConnectionState) => void>();

  connect(...others: MockSignalingTransport[]): void {
    for (const other of others) {
      this.peers.add(other);
      other.peers.add(this);
    }
  }

  send(envelope: SignalEnvelope): void {
    if (this.closed) return;
    this.sent.push(envelope);
    for (const peer of this.peers) peer.receive(envelope);
  }

  receive(envelope: SignalEnvelope): void {
    if (this.closed) return;
    for (const listener of this.envelopeListeners) listener(envelope);
  }

  onEnvelope(listener: (envelope: SignalEnvelope) => void): () => void {
    this.envelopeListeners.add(listener);
    return () => this.envelopeListeners.delete(listener);
  }

  onPeers(listener: (peers: RoomPeer[]) => void): () => void {
    this.peerListeners.add(listener);
    listener([]);
    return () => this.peerListeners.delete(listener);
  }

  onState(listener: (state: SignalingConnectionState) => void): () => void {
    this.stateListeners.add(listener);
    listener(this.state);
    return () => this.stateListeners.delete(listener);
  }

  setState(state: SignalingConnectionState): void {
    this.state = state;
    for (const listener of this.stateListeners) listener(state);
  }

  sentTypes(): string[] {
    return this.sent.map((envelope) => envelope.type);
  }

  sentOfType(type: SignalEnvelope["type"]): SignalEnvelope[] {
    return this.sent.filter((envelope) => envelope.type === type);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.state = "closed";
    for (const listener of this.stateListeners) listener("closed");
    this.envelopeListeners.clear();
    this.peerListeners.clear();
    this.stateListeners.clear();
    this.peers.clear();
  }
}
