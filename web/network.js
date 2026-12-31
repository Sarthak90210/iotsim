// The home network in the card of a laptop or a router: who is on it, and what the laptop does there.
import { el } from './ui.js';

/// What a laptop saw on the network, by part: the newest last.
export const events = {};
const KEEP = 200;
export function note(m) {
  const { t, epoch, id, ...event } = m, list = events[id] ??= [];
  list.push(event); if (list.length > KEEP) list.splice(0, list.length - KEEP);
}

const cut = (s, n) => (s.length > n ? `${s.slice(0, n)}…` : s);
export function words(e) {
  switch (e.k) {
    case 'ping': return e.error ? `${e.to}: ${e.error}` : e.end ? `${e.to}: ${e.got} of ${e.sent} came back` : e.ms === null ? `${e.ip}: no answer` : `${e.ip} answered in ${e.ms} ms`;
    case 'mqtt': return `${e.topic} = ${cut(e.text, 120)}${e.retain ? ' (kept)' : ''}`;
    case 'client': return `${e.client} ${e.joined ? 'joined' : 'left'} the MQTT server`;
    case 'page': return e.error ? `${e.url}: ${e.error}` : `${e.url} (${e.status})\n${cut(e.text.trim(), 600)}`;
    case 'ble': return e.error ? `BLE ${e.board}: ${e.error}` : `BLE ${e.board}: ${e.text}`;
    default: return e.error || '';
  }
}

/// `on` has send(message) and browse(spec, address). Returns the elements and what keeps them current.
export function panel(spec, on) {
  const id = spec.id, root = el('div', { className: 'lan' });
  if (spec.kind === 'router') {
    const list = el('ul'); let shown;
    root.append(el('h3', { textContent: 'Devices' }), list);
    return [root, s => {
      const devices = s.devices || [], now = JSON.stringify([s.on, devices]); if (now === shown) return; shown = now;
      list.replaceChildren(...(devices.length ? devices.map(d => el('li', {}, el('b', { textContent: d.name || d.id }), el('span', { textContent: d.ip }), el('small', { textContent: `${d.what}, ${d.rssi} dBm` })))
        : [el('li', { className: 'none', textContent: s.on ? 'Nothing has joined yet.' : 'The router is off.' })]));
    }];
  }
  const line = (label, placeholder, ...buttons) => { const input = el('input', { className: 'field', type: 'text', placeholder, ariaLabel: label, spellcheck: false, autocomplete: 'off' }); return [input, el('form', {}, input, ...buttons)]; };
  const button = (text, props) => el('button', { className: 'soft', textContent: text, type: 'button', ...props });
  const open = button('Open', { type: 'submit' }), ping = button('Ping'), [address, go] = line('Address or name', 'sensor.local', open, ping);
  go.onsubmit = e => { e.preventDefault(); on.browse(spec, address.value.trim() || 'router'); };
  ping.onclick = () => on.send({ t: 'lan', id, do: 'ping', to: (address.value.trim() || 'router').replace(/^\w+:\/\//, '').replace(/[:/].*$/, '') });
  const publish = button('Publish', { type: 'submit' }), [topic, say] = line('MQTT topic', 'topic'), [text] = line('MQTT message', 'message');
  say.append(text, publish); say.className = 'say';
  say.onsubmit = e => { e.preventDefault(); if (topic.value.trim()) on.send({ t: 'lan', id, do: 'publish', topic: topic.value.trim(), text: text.value }); };
  const log = el('ol', { className: 'lan-log', ariaLabel: 'Network log' }); let last, joined, shownNets, shownBle;
  const nets = el('ul', { className: 'lan-nets', ariaLabel: 'Networks in range' });
  const netsTitle = el('h3', { textContent: 'Networks in range' });
  const bleTitle = el('h3', { textContent: 'Bluetooth LE', hidden: true });
  const bleList = el('ul', { className: 'lan-ble', ariaLabel: 'Bluetooth LE devices', hidden: true });
  const bleSend = (board, cmd) => on.send({ t: 'lan', id, do: 'ble', board, cmd });
  root.append(go, say, log, netsTitle, nets, bleTitle, bleList);
  return [root, s => {
    if (joined !== s.joined) { joined = s.joined; for (const b of [open, ping, publish]) b.disabled = !joined; }
    say.hidden = !Array.isArray(s.mqtt);
    const listNets = s.networks || [], netKey = JSON.stringify([s.joined, spec.props?.ssid, listNets]);
    if (netKey !== shownNets) {
      shownNets = netKey;
      nets.replaceChildren(...(listNets.length ? listNets.map(n => {
        const here = s.joined && spec.props?.ssid === n.ssid;
        const join = button(here ? 'Joined' : 'Join', { disabled: here || !on.edit, onclick: () => on.edit(spec, { ssid: n.ssid, ...(n.secure ? {} : { password: '' }) }) });
        return el('li', {}, el('b', { textContent: n.ssid }), el('small', { textContent: `${n.secure ? 'WPA2' : 'Open'}, ch ${n.channel}, ${n.rssi} dBm` }), join);
      }) : [el('li', { className: 'none', textContent: 'No networks in range.' })]));
    }
    const listBle = s.ble || [], bleKey = JSON.stringify(listBle);
    if (bleKey !== shownBle) {
      shownBle = bleKey;
      bleTitle.hidden = bleList.hidden = listBle.length === 0;
      bleList.replaceChildren(...listBle.map(d => {
        const label = d.name ? `${d.name} (${d.id})` : d.id;
        const svc = d.services?.length ? d.services.join(', ') : (d.advertising ? 'advertising' : 'idle');
        const link = button(d.connected ? 'Disconnect' : 'Connect', { disabled: !d.connected && !d.advertising, onclick: () => bleSend(d.id, d.connected ? 'disconnect' : 'connect') });
        const disc = button('Discover', { disabled: !d.connected, onclick: () => bleSend(d.id, 'discover') });
        const handle = el('input', { className: 'field', type: 'text', placeholder: '0x002a', ariaLabel: 'GATT handle', spellcheck: false, autocomplete: 'off' });
        const value = el('input', { className: 'field', type: 'text', placeholder: 'hex', ariaLabel: 'GATT hex value', spellcheck: false, autocomplete: 'off' });
        const rd = button('Read', { disabled: !d.connected, onclick: () => { if (handle.value.trim()) bleSend(d.id, `read ${handle.value.trim()}`); } });
        const wr = button('Write', { disabled: !d.connected, onclick: () => { if (handle.value.trim()) bleSend(d.id, `write ${handle.value.trim()} ${value.value.trim()}`); } });
        const row = el('div', { className: 'ble-actions' }, link, disc, handle, value, rd, wr);
        return el('li', {}, el('b', { textContent: label }), el('small', { textContent: svc }), row);
      }));
    }
    const list = events[id] || [], newest = list.at(-1); if (newest === last) return; last = newest;
    const down = log.scrollHeight - log.scrollTop - log.clientHeight < 30;
    log.replaceChildren(...list.slice(-60).map(e => el('li', { className: e.error || e.ms === null ? 'bad' : '', textContent: words(e) })));
    if (down) log.scrollTop = log.scrollHeight;
  }];
}
