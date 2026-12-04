"use client";

import Link from "next/link";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ArrowLeft, Bluetooth, Ghost, MessageSquare, Moon, RefreshCw, Send, ShieldAlert, Sparkles } from "lucide-react";
import { BleTransportAdapter, WebBluetoothGattDriver } from "../../src/lib/network/adapters/ble-transport";
import { enqueueMessage, getQueuedMessages, syncOutbox, type QueuedMessage } from "../../src/lib/offline/outbox";

const GHOSTNET_BLE_SERVICE_UUID = "7f510001-1b15-4f0a-9c3d-7a5b8e2d0001";
const GHOSTNET_BLE_CHARACTERISTIC_UUID = "7f510002-1b15-4f0a-9c3d-7a5b8e2d0001";
const NODE_ID_STORAGE_KEY = "ghostnet-node-id";

type DeliveryState = QueuedMessage["state"] | "accepted" | "ble-sent" | "ble-rx";
type Message = Omit<QueuedMessage, "state"> & { state: DeliveryState; status?: string; classification?: string };

function createSafeId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function getOrCreateNodeId(): string {
  const configured = process.env.NEXT_PUBLIC_GHOSTNET_NODE_ID?.trim();
  if (configured) return configured;
  try {
    const saved = window.localStorage.getItem(NODE_ID_STORAGE_KEY);
    if (saved && saved.trim()) return saved.trim();
    const generated = `GN-WEB-${createSafeId().slice(0, 6).toUpperCase()}`;
    window.localStorage.setItem(NODE_ID_STORAGE_KEY, generated);
    return generated;
  } catch {
    return `GN-WEB-${createSafeId().slice(0, 6).toUpperCase()}`;
  }
}

export default function MessagesPage() {
  const [nodeId, setNodeId] = useState("GN-LOCAL-001");
  const [messages, setMessages] = useState<Message[]>([]);
  const [bleMessages, setBleMessages] = useState<Message[]>([]);
  const [body, setBody] = useState("");
  const [priority, setPriority] = useState<"critical" | "high" | "normal">("normal");
  const [status, setStatus] = useState("Loading local message store…");
  const [busy, setBusy] = useState(false);
  const [bleBusy, setBleBusy] = useState(false);
  const [bleConnected, setBleConnected] = useState(false);
  const [blePeerName, setBlePeerName] = useState<string | null>(null);
  const [bleSupported, setBleSupported] = useState(false);

  const bleAdapterRef = useRef<BleTransportAdapter | null>(null);
  const bleUnsubRef = useRef<(() => void) | null>(null);
  const bleMessagesRef = useRef<Message[]>([]);
  bleMessagesRef.current = bleMessages;

  const refresh = useCallback(async (currentBleMessages?: Message[]) => {
    const local = await getQueuedMessages();
    let remote: Message[] = [];
    try {
      if (navigator.onLine) {
        const response = await fetch("/api/messages", { cache: "no-store" });
        if (response.ok) {
          const data = await response.json();
          remote = data.messages ?? [];
        }
      }
      setStatus((prev) => {
        if (prev.startsWith("Loading") || prev.startsWith("Offline")) {
          return navigator.onLine ? "Server reachable · local outbox retained" : "Offline · messages remain on this device";
        }
        return prev;
      });
    } catch {
      setStatus((prev) => (prev.startsWith("BLE") || prev.startsWith("Sent over BLE") || prev.startsWith("Received BLE") ? prev : "Offline or server unavailable · local outbox active"));
    }
    const byId = new Map<string, Message>();
    [...remote, ...local, ...(currentBleMessages ?? bleMessagesRef.current)].forEach((message) => byId.set(message.id, message));
    setMessages([...byId.values()].sort((a, b) => b.createdAt.localeCompare(a.createdAt)));
  }, []);

  const runSync = useCallback(async () => {
    if (busy || !navigator.onLine) return;
    setBusy(true);
    try {
      const result = await syncOutbox();
      setStatus(`Sync complete · ${result.sent} sent · ${result.pending} pending · ${result.failed} failed`);
    } finally {
      setBusy(false);
      await refresh();
    }
  }, [busy, refresh]);

  useEffect(() => {
    setNodeId(getOrCreateNodeId());
    setBleSupported(typeof navigator !== "undefined" && "bluetooth" in navigator);
    void refresh();
    const onOnline = () => { void runSync(); };
    window.addEventListener("online", onOnline);
    const poll = window.setInterval(() => {
      if (navigator.onLine) void refresh();
    }, 3000);
    return () => {
      window.removeEventListener("online", onOnline);
      window.clearInterval(poll);
      bleUnsubRef.current?.();
      bleUnsubRef.current = null;
      void bleAdapterRef.current?.stop();
      bleAdapterRef.current = null;
    };
  }, [refresh, runSync]);

  async function disconnectBle() {
    bleUnsubRef.current?.();
    bleUnsubRef.current = null;
    const adapter = bleAdapterRef.current;
    bleAdapterRef.current = null;
    setBleConnected(false);
    setBlePeerName(null);
    if (adapter) {
      try { await adapter.stop(); } catch { /* ignore */ }
    }
    setStatus("BLE peer disconnected · local outbox remains active");
  }

  async function connectBle() {
    if (bleBusy) return;
    if (bleConnected) {
      await disconnectBle();
      return;
    }
    setBleBusy(true);
    try {
      const driver = new WebBluetoothGattDriver({
        serviceUuid: GHOSTNET_BLE_SERVICE_UUID,
        characteristicUuid: GHOSTNET_BLE_CHARACTERISTIC_UUID,
        filterByService: true,
        onDisconnect: () => {
          bleUnsubRef.current?.();
          bleUnsubRef.current = null;
          bleAdapterRef.current = null;
          setBleConnected(false);
          setBlePeerName(null);
          setStatus("BLE peer disconnected");
        },
      });
      const adapter = new BleTransportAdapter({
        id: "web-ble-central",
        driver,
        mtu: 20,
        writeDelayMs: 15,
        allowBroadcast: true,
      });
      await adapter.initialize();
      await adapter.start();
      bleUnsubRef.current = adapter.onReceive((incoming) => {
        const text = new TextDecoder().decode(incoming.payload);
        const receivedItem: Message = {
          id: incoming.messageId,
          senderId: incoming.sourceNodeId,
          destinationId: incoming.destinationNodeId ?? "broadcast",
          body: text,
          priority: "normal",
          createdAt: incoming.createdAt,
          expiresAt: incoming.expiresAt,
          state: "ble-rx",
        };
        if (!bleMessagesRef.current.some((item) => item.id === receivedItem.id)) {
          const next = [receivedItem, ...bleMessagesRef.current];
          bleMessagesRef.current = next;
          setBleMessages(next);
          void refresh(next);
        }
        setStatus(`Received BLE message from ${incoming.sourceNodeId}`);
      });
      bleAdapterRef.current = adapter;
      const peerLabel = driver.peerName?.trim() || "GhostNet BLE node";
      setBleConnected(true);
      setBlePeerName(peerLabel);
      setStatus(`BLE connected to ${peerLabel} (no internet required)`);
    } catch (error) {
      setStatus(`BLE connect failed: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      setBleBusy(false);
    }
  }

  async function sendMessage() {
    if (!body.trim()) return;
    const message: QueuedMessage = {
      id: createSafeId(),
      senderId: nodeId,
      destinationId: "broadcast",
      body: body.trim(),
      priority,
      createdAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
      state: "queued",
    };
    await enqueueMessage(message);
    setBody("");

    const bleAdapter = bleAdapterRef.current;
    if (bleConnected && bleAdapter) {
      const result = await bleAdapter.send({
        messageId: message.id,
        sourceNodeId: message.senderId,
        destinationNodeId: "broadcast",
        payload: new TextEncoder().encode(message.body),
        createdAt: message.createdAt,
        expiresAt: message.expiresAt,
        hopCount: 0,
        maxHops: 5,
      });
      if (result.accepted) {
        const sentCopy: Message = { ...message, state: "ble-sent" };
        const nextBle = [sentCopy, ...bleMessagesRef.current];
        setBleMessages(nextBle);
        setStatus(`Sent over BLE to ${blePeerName ?? "nearby peer"}`);
        await refresh(nextBle);
        return;
      }
      setStatus(`BLE send failed (${result.reason ?? "unknown"}) · saved in local outbox`);
    } else {
      setStatus("Saved to this device before network transmission.");
    }

    await refresh();
    if (navigator.onLine && !bleConnected) await runSync();
  }

  const pending = useMemo(() => messages.filter((message) => message.state === "queued" || message.state === "failed").length, [messages]);

  return (
    <main className="message-page halloween-theme">
      <header className="message-top"><Link href="/" className="back-link"><ArrowLeft size={16} /> Back to the night watch</Link><div className="message-top-right"><span className="season-tag"><Sparkles size={12} /> NODE {nodeId}</span><span className="simulation">{bleConnected ? `BLE CONNECTED · ${blePeerName}` : "OFFLINE-FIRST MESSAGE CENTER"}</span></div></header>
      <section className="message-wrap">
        <div className="message-hero">
          <div><small className="eyebrow"><span>✦</span> MIDNIGHT TRANSMISSION</small><h1>Send a signal<br /><em>through the silence.</em></h1><p>Compose a message. GhostNet saves it locally and transmits over Bluetooth LE when paired or syncs over local API.</p></div>
          <div className="message-ghost" aria-hidden="true"><div className="message-moon" /><Ghost size={100} strokeWidth={1.15} /><span>BOO—T NOT LOST</span></div>
        </div>

        <div className="notice"><ShieldAlert size={18} /><span><b>Direct BLE bridge:</b> {bleSupported ? "Click Connect Bluetooth (BLE) in Chrome/Edge to pair directly with the GhostNet Android app (no internet/Wi-Fi required between devices)." : "Web Bluetooth is unavailable in this browser (use Chrome or Edge on localhost/HTTPS for BLE, or sync over local API)."}</span></div>

        <section className="compose-panel">
          <div className="compose-heading">
            <div><span className="compose-icon"><MessageSquare size={17} /></span><div><h2>Compose transmission</h2><p>Your message is stored on this device first.</p></div></div>
            <div className="list-heading-actions">
              <button className="secondary-button" onClick={connectBle} disabled={bleBusy || !bleSupported}>
                <Bluetooth size={14} /> {bleBusy ? "Connecting BLE…" : bleConnected ? "Disconnect BLE" : "Connect Bluetooth (BLE)"}
              </button>
              <span className="local-badge"><span className="pulse-dot" /> {bleConnected ? "BLE LIVE" : "LOCAL OUTBOX"}</span>
            </div>
          </div>
          <label className="field-label" htmlFor="message-body">MESSAGE CONTENT</label>
          <textarea id="message-body" value={body} onChange={(event) => setBody(event.target.value)} placeholder="Type your emergency or network message…" maxLength={2000} />
          <div className="compose-actions"><label className="priority-select-label">PRIORITY<select value={priority} onChange={(event) => setPriority(event.target.value as typeof priority)}><option value="critical">Critical</option><option value="high">High</option><option value="normal">Normal</option></select></label><span className="character-count">{body.length}/2000</span><button className="primary-button" onClick={sendMessage} disabled={!body.trim()}><Send size={15} /> {bleConnected ? "Send via BLE" : "Save and send"}</button></div>
        </section>

        <section className="message-list-panel">
          <div className="list-heading"><div><small className="panel-kicker">RECENT TRANSMISSIONS</small><h2>Message history</h2><p>{status}</p></div><div className="list-heading-actions"><span className="pending-count">{pending} pending</span><button className="secondary-button" onClick={runSync} disabled={busy || !navigator.onLine}><RefreshCw size={14} className={busy ? "spin" : ""} /> Sync outbox</button></div></div>
          {messages.length ? messages.map((message) => <article className="message-row" key={message.id}><span className="message-symbol"><MessageSquare size={17} /></span><div className="message-copy"><div><b>{message.senderId}</b><time>{new Date(message.createdAt).toLocaleString()}</time></div><p>{message.body}</p><small>{message.destinationId} · expires {new Date(message.expiresAt).toLocaleString()}</small></div><span className={`priority ${message.priority}`}>{message.priority}</span><span className="delivery-state">{message.state}</span></article>) : <div className="empty-message"><span>👻</span><b>No transmissions yet</b><p>It's quiet out there. Compose a message to start the local outbox.</p></div>}
        </section>
        <footer><span>GHOSTNET v0.2.0 <i>·</i> MIDNIGHT MESSAGE SERVICE</span><span><Moon size={13} /> Messages stay local until sync <b>✦</b></span></footer>
      </section>
    </main>
  );
}
