// Test-mode checkout page (stands in for Razorpay during development).
const gw = document.currentScript?.dataset.gw ?? document.querySelector('script[data-gw]').dataset.gw;
const msg = document.getElementById('msg');
for (const b of document.querySelectorAll('button[data-outcome]')) {
  b.addEventListener('click', async () => {
    document.querySelectorAll('button').forEach((x) => (x.disabled = true));
    msg.textContent = 'Processing…';
    try {
      const r = await fetch(`/mock-gateway/${encodeURIComponent(gw)}/pay`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ outcome: b.dataset.outcome }) });
      const j = await r.json();
      if (!r.ok) throw new Error(j?.error?.message ?? 'Failed');
      location.href = j.returnUrl;
    } catch (e) {
      msg.textContent = e.message;
      document.querySelectorAll('button').forEach((x) => (x.disabled = false));
    }
  });
}
