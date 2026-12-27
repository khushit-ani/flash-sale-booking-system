const $ = id => document.getElementById(id);
let token = localStorage.getItem('token');
let payKey = null;
let eventId = null, selectedSeat = null, holdTimer = null, holdUntil = null, authMode = 'register', queuePoll = null;
const api = async (url, options = {}) => {
  const headers = { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(options.headers || {}) };
  const response = await fetch(url, { ...options, headers });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw Object.assign(new Error(data.error || `Request failed (${response.status})`), { status: response.status });
  return data;
};
function show(id) { ['authPanel','queuePanel','bookingPanel','confirmation'].forEach(x => $(x).classList.toggle('hidden', x !== id)); }
function notice(message, good = false) { $('notice').textContent = message; $('notice').style.color = good ? '#1e5947' : '#9b4a2c'; }

$('toggleAuth').onclick = () => { authMode = authMode === 'register' ? 'login' : 'register'; $('authSubmit').textContent = authMode === 'register' ? 'Create account' : 'Log in'; $('toggleAuth').textContent = authMode === 'register' ? 'I already have an account' : 'Create a new account'; };
$('authForm').onsubmit = async e => {
  e.preventDefault(); $('authSubmit').disabled = true;
  try {
    const data = await api(`/${authMode}`, { method: 'POST', body: JSON.stringify({ email: $('email').value, password: $('password').value }) });
    token = data.token; localStorage.setItem('token', token); $('logout').classList.remove('hidden'); await enterSale();
  } catch (err) { alert(err.message); } finally { $('authSubmit').disabled = false; }
};
$('logout').onclick = () => { localStorage.clear(); token = null; location.reload(); };

async function enterSale() {
  $('logout').classList.remove('hidden');
  const events = await api('/events');
  if (!events.length) throw new Error('No event is configured in the database.');
  eventId = events[0].id; $('eventName').textContent = events[0].name;
  await joinQueue();
}
async function joinQueue() {
  show('queuePanel'); $('joinQueue').classList.add('hidden');
  try {
    await api('/queue/join', { method: 'POST', body: '{}' });
    pollQueue();
  } catch (err) { $('queueMessage').textContent = err.message; $('joinQueue').classList.remove('hidden'); }
}
async function pollQueue() {
  if (queuePoll) clearInterval(queuePoll);
  const check = async () => {
    try {
      const status = await api('/queue/status');
      if (status.status === 'ADMITTED') { clearInterval(queuePoll); $('queueTitle').textContent = 'You’re in!'; $('queueMessage').textContent = 'Your booking window is open.'; await showSeats(); }
      else { $('queueTitle').textContent = `You’re #${status.position} in line`; $('queueMessage').textContent = 'Keep this tab open. We’ll let you in automatically.'; $('queueBar').style.width = `${Math.max(5, 100 / (status.position + 1))}%`; }
    } catch (err) { clearInterval(queuePoll); $('queueMessage').textContent = err.message; $('joinQueue').classList.remove('hidden'); }
  };
  await check(); queuePoll = setInterval(check, 2000);
}
$('joinQueue').onclick = joinQueue;

async function showSeats() { show('bookingPanel'); await refreshSeats(); }
function selectSeat(seat) {
  if (selectedSeat !== seat.id) payKey = null;
  selectedSeat = seat.id; holdUntil = new Date(seat.hold_until).getTime();
  $('selectedLabel').textContent = seat.label; $('payButton').disabled = false;
  if (holdTimer) clearInterval(holdTimer);
  holdTimer = setInterval(updateClock, 1000); updateClock();
}
async function refreshSeats() {
  try {
    const seats = await api(`/events/${eventId}/seats`);
    const holds = await api(`/events/${eventId}/my-holds`);
    if (!selectedSeat && holds.length) selectSeat(holds[0]);
    $('seats').innerHTML = '';
    seats.forEach(seat => {
      const own = holds.find(h => h.id === seat.id); const b = document.createElement('button'); b.className = `seat ${seat.status}${selectedSeat === seat.id ? ' mine' : ''}`; b.textContent = seat.label; b.title = `${seat.label}: ${seat.status}`; b.disabled = seat.status !== 'AVAILABLE' && !own && selectedSeat !== seat.id;
      b.onclick = () => { if (own) { selectSeat(own); refreshSeats(); } else holdSeat(seat.id, seat.label); }; $('seats').appendChild(b);
    });
  } catch (err) { notice(err.message); }
}
async function holdSeat(id, label) {
  try {
    const hold = await api(`/seats/${id}/hold`, { method: 'POST', body: '{}' });
    selectedSeat = id; payKey = null; holdUntil = new Date(hold.hold_until).getTime(); $('selectedLabel').textContent = label; $('payButton').disabled = false; notice('Seat held for five minutes. Complete payment before the timer ends.', true);
    if (holdTimer) clearInterval(holdTimer);
    updateClock(); holdTimer = setInterval(updateClock, 1000); await refreshSeats();
  } catch (err) { notice(err.message); await refreshSeats(); }
}
function updateClock() {
  const left = Math.max(0, Math.ceil((holdUntil - Date.now()) / 1000)); $('holdClock').textContent = left ? `Hold expires in ${Math.floor(left/60)}:${String(left%60).padStart(2,'0')}` : 'Hold expired — select another seat';
  if (!left) { clearInterval(holdTimer); $('payButton').disabled = true; selectedSeat = null; $('selectedLabel').textContent = 'None'; refreshSeats(); }
}
$('refreshSeats').onclick = refreshSeats;
$('payButton').onclick = async () => {
  if (!selectedSeat) return;
  $('payButton').disabled = true;
  payKey ||= crypto.randomUUID();
  try {
    const result = await api(`/seats/${selectedSeat}/pay`, { method: 'POST', headers: { 'Idempotency-Key': payKey }, body: '{}' });
    payKey = null; selectedSeat = null; clearInterval(holdTimer); $('confirmationText').textContent = `Seat ${$('selectedLabel').textContent} is confirmed. Booking reference: #${result.booking.id}.`; show('confirmation');
  } catch (err) { if (err.status && err.status < 500) payKey = null; notice(err.message); $('payButton').disabled = false; await refreshSeats(); }
};
$('bookAnother').onclick = async () => { selectedSeat = null; $('selectedLabel').textContent = 'None'; $('payButton').disabled = true; await showSeats(); };

(async () => {
  try { if (token) await enterSale(); else show('authPanel'); }
  catch (err) { show('authPanel'); alert(err.message); }
})();
