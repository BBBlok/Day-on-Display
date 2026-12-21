const walletLabels = [
  ['tron', 'USDT · TRON (TRC‑20)'],
  ['evm', 'USDT / USDC / ETH · Ethereum Mainnet'],
  ['solana', 'USDT / USDC / SOL · Solana'],
];

const bundledData = typeof DOD_SUPPORT_DATA === 'undefined' ? null : DOD_SUPPORT_DATA;

export function createSupportPage({ I, h, showStatus, data = bundledData }) {
  const msg = I.message;
  const donationAlerts = data?.links?.donationAlerts;
  const caption = donationAlerts
    ? copyButton('DonationAlerts', msg('support.copyDonationLink'), donationAlerts, 'support.linkCopied', 'support.linkCopyFailed')
    : 'DonationAlerts';

  function copyButton(text, label, value, copied, failed) {
    const copy = h('button', 's-mini', { type: 'button', 'aria-label': label, title: label }, text);
    copy.addEventListener('click', async () => {
      try {
        await navigator.clipboard.writeText(value);
      } catch {
        showStatus(failed);
        return;
      }
      showStatus(copied);
    });
    return copy;
  }

  function walletRow([key, label]) {
    const address = data?.wallets?.[key];
    const parts = [h('strong', 's-label', null, label)];
    if (address) {
      const value = h('code', null, null, address);
      value.addEventListener('pointerdown', event => event.stopPropagation());
      const copy = copyButton(msg('support.copy'), msg('support.copyWallet', { wallet: label }), address, 'support.copied', 'support.copyFailed');
      parts.push(h('div', 's-support-address', null, [value, copy]));
    } else {
      parts.push(h('span', 's-note s-note-top', null, msg('support.walletPending')));
    }
    return h('li', 's-support-wallet', null, parts);
  }

  const topLabel = h('div', 's-section', null, msg('support.top'));
  const top = h('ol', 's-support-top', { role: 'list' });
  const divider = h('hr', 's-support-divider');
  const othersLabel = h('div', 's-section', null, msg('support.others'));
  const others = h('ul', 's-support-names');
  const total = h('span');
  const frequency = h('span', 's-support-frequency', null, [' · ', msg('support.checkFrequency')]);
  let unbind;

  function update(snapshot, enabled) {
    const count = snapshot?.totalSupporters;
    const names = snapshot?.nicknames ?? [];
    unbind?.();
    unbind = I.bind(total, 'textContent', count == null
      ? msg('support.statsPending')
      : msg('support.total', () => ({ count: I.number(count) })));
    frequency.hidden = count == null || !enabled;
    topLabel.hidden = top.hidden = divider.hidden = !names.length;
    othersLabel.hidden = others.hidden = names.length <= 10;
    top.replaceChildren(...names.slice(0, 10).map((name, index) => h('li', null, null, [
      h('span', 's-support-rank', { 'aria-hidden': 'true' }, `${index + 1}.`),
      h('span', null, null, name),
    ])));
    others.replaceChildren(...names.slice(10).map(name => h('li', null, null, name)));
  }

  update(null, false);
  const children = [
    topLabel, top, divider,
    h('p', 's-note s-note-top s-support-total', null, [total, frequency]),
    h('hr', 's-support-divider'),
    h('p', 's-note s-note-top', null, msg('support.intro')),
    h('figure', 's-support-platform', null, [
      h('img', null, { src: 'support-donationalerts.png', alt: msg('support.donationQr'), width: 176, height: 176 }),
      h('figcaption', 's-label', null, caption),
    ]),
    h('div', 's-section', null, msg('support.wallets')),
    h('ul', 's-support-wallets', null, walletLabels.map(walletRow)),
    othersLabel, others,
  ];
  return { children, update };
}
