// Stub market maker: proves the darkpool-mm unit starts with its own env (never RELAYER_KEY).
const ok = !!process.env.HOST_URL && !!process.env.MM_KEY && !process.env.RELAYER_KEY;
console.log(`stub mm: HOST_URL=${process.env.HOST_URL} MM_KEY set=${!!process.env.MM_KEY} RELAYER_KEY absent=${!process.env.RELAYER_KEY} ok=${ok}`);
setInterval(async () => {
  try { const r = await fetch(`${process.env.HOST_URL}/health`); console.log('stub mm: host health', r.status); } catch (e) { console.log('stub mm:', e.message); }
}, 60000);
