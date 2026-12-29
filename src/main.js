import { onAuthStateChanged } from 'firebase/auth';
import {
  addDoc,
  collection,
  deleteDoc,
  doc,
  getDocFromServer,
  onSnapshot,
  query,
  updateDoc,
  where
} from 'firebase/firestore';
import {
  auth,
  db,
  OperationType,
  handleFirestoreError,
  getStandaloneUrl,
  isEmbeddedPreview,
  signInWithGoogle,
  signOutUser
} from './firebase.js';
import {
  clearAccessToken,
  fetchGoogleCalendarEvents,
  googleGIconSvg,
  isGmailApiConfigured,
  listGoogleCalendars,
  sendGmailInvite
} from './services/googleAuth.js';

const SUBJECTS = ['Greek', 'Math', 'History', 'ELA', 'Science', 'Technology'];
const CHANNELS = ['All Class', ...SUBJECTS];
const PRESET_COLORS = ['#0D7377', '#2563EB', '#4F46E5', '#D97706', '#059669', '#E0523D'];
const STATUS_OPTIONS = [
  'Online - Ready to Collaborate',
  'Offline',
  'Busy',
  'Do not disturb'
];
const EMAIL_RE = /^[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+[.][a-zA-Z]{2,}$/;

const urlParams = new URLSearchParams(window.location.search);
const rawInviteCode = (urlParams.get('code') || '').trim().toUpperCase();
const INVITE_CODE_FROM_URL = /^[A-Z0-9-]{4,20}$/.test(rawInviteCode) ? rawInviteCode : '';

const VIEW_META = {
  calendar: ['Shared Assignment Calendar', 'Upload assignments or pull from classroom feeds across Greek, Math, History, ELA, Science, and Technology'],
  chat: ['Class Chat', 'Real-time class channels with live online classmates'],
  docs: ['Shared Documents', 'Collaborate together on shared class notes and study guides'],
  whiteboard: ['Collaborative Whiteboard', 'Sketch models, diagrams, and flowcharts live with classmates']
};

const state = {
  user: null,
  profile: null,
  classroom: null,
  members: [],
  assignments: [],
  messages: [],
  docs: [],
  boards: [],
  invitations: [],
  unsubs: [],
  heartbeatId: null,
  view: 'calendar',
  ui: {
    calMode: 'calendar',
    calSubject: 'All',
    calSource: 'All',
    activeChannel: 'All Class',
    activeDocId: null,
    docSubject: 'All',
    showDocHistory: false,
    activeBoardId: null,
    wbTool: 'pen',
    wbColor: '#2563EB',
    wbSize: 4
  }
};

function esc(v) {
  return String(v == null ? '' : v)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function initials(name) {
  const parts = String(name || 'ST').trim().split(/\s+/);
  return ((parts[0]?.[0] || 'S') + (parts[1]?.[0] || parts[0]?.[1] || '')).toUpperCase();
}

function subjectPill(subj) {
  return `<span class="subject-pill"><span class="subject-dot subj-${esc(subj)}"></span>${esc(subj)}</span>`;
}

function avatarHtml(person, sizeCls = '') {
  const cls = `avatar${sizeCls ? ' ' + sizeCls : ''}`;
  const url = person?.avatarUrl || person?.authorAvatar || '';
  const name = person?.displayName || person?.authorName || person?.name || 'Student';
  const color = person?.avatarColor || person?.authorColor || '#0D7377';
  if (url) {
    return `<div class="${cls}"><img src="${esc(url)}" alt="${esc(name)} avatar"></div>`;
  }
  return `<div class="${cls}" style="background:${esc(color)}">${esc(initials(name))}</div>`;
}

function normalizeStatusText(raw) {
  return STATUS_OPTIONS.includes(raw) ? raw : STATUS_OPTIONS[0];
}

function isMemberOnline(m) {
  if (!m) return false;
  if (m.statusText === 'Offline') return false;
  if (state.user && m.uid === state.user.uid) return true;
  return Boolean(m.isOnline) && (Date.now() - Number(m.lastSeen || 0) < 180000);
}

function getMemberEffectiveStatus(m) {
  if (!isMemberOnline(m)) return 'Offline';
  return normalizeStatusText(m?.statusText);
}

function presenceDotClass(m) {
  const st = getMemberEffectiveStatus(m);
  if (st === 'Offline') return 'offline';
  if (st === 'Busy') return 'busy';
  if (st === 'Do not disturb') return 'dnd';
  return '';
}

function formatTime(ts) {
  if (!ts) return '';
  try {
    return new Date(ts).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  } catch {
    return '';
  }
}

function renderSafeDoc(container, raw) {
  container.textContent = '';
  let ul = null;
  function appendInline(parent, text) {
    text.split(/(\*\*[^*]+\*\*|`[^`]+`)/g).forEach((part) => {
      if (part.startsWith('**') && part.endsWith('**') && part.length > 4) {
        const strong = document.createElement('strong');
        strong.textContent = part.slice(2, -2);
        parent.appendChild(strong);
      } else if (part.startsWith('`') && part.endsWith('`') && part.length > 2) {
        const code = document.createElement('code');
        code.className = 'mono';
        code.style.background = '#E2E8F0';
        code.style.padding = '1px 5px';
        code.style.borderRadius = '4px';
        code.textContent = part.slice(1, -1);
        parent.appendChild(code);
      } else {
        parent.appendChild(document.createTextNode(part));
      }
    });
  }
  String(raw || '').split('\n').forEach((rawLine) => {
    const line = rawLine.trim();
    if (!line) { ul = null; return; }
    if (line.startsWith('## ')) {
      ul = null;
      const h = document.createElement('h4');
      h.style.margin = '12px 0 6px';
      h.style.fontSize = '1rem';
      h.textContent = line.slice(3);
      container.appendChild(h);
    } else if (line.startsWith('- ')) {
      if (!ul) {
        ul = document.createElement('ul');
        ul.style.margin = '4px 0 10px';
        ul.style.paddingLeft = '20px';
        container.appendChild(ul);
      }
      const li = document.createElement('li');
      li.style.marginBottom = '4px';
      appendInline(li, line.slice(2));
      ul.appendChild(li);
    } else {
      ul = null;
      const p = document.createElement('p');
      p.style.margin = '0 0 8px';
      appendInline(p, line);
      container.appendChild(p);
    }
  });
}

function resizeAvatarFile(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error('Could not read selected image file.'));
    reader.onload = (ev) => {
      const img = new Image();
      img.onerror = () => reject(new Error('Please choose a valid PNG, JPG, or WebP image.'));
      img.onload = () => {
        const canvas = document.createElement('canvas');
        const size = 128;
        canvas.width = size;
        canvas.height = size;
        const ctx = canvas.getContext('2d');
        const minSide = Math.min(img.width, img.height);
        const sx = (img.width - minSide) / 2;
        const sy = (img.height - minSide) / 2;
        ctx.drawImage(img, sx, sy, minSide, minSide, 0, 0, size, size);
        resolve(canvas.toDataURL('image/jpeg', 0.82));
      };
      img.src = ev.target.result;
    };
    reader.readAsDataURL(file);
  });
}

function resizeLogoFile(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error('Could not read selected logo file.'));
    reader.onload = (ev) => {
      const img = new Image();
      img.onerror = () => reject(new Error('Please choose a valid PNG, JPG, or WebP logo image.'));
      img.onload = () => {
        const maxSide = 192;
        const scale = Math.min(1, maxSide / Math.max(img.width || 1, img.height || 1));
        const w = Math.max(1, Math.round(img.width * scale));
        const h = Math.max(1, Math.round(img.height * scale));
        const canvas = document.createElement('canvas');
        canvas.width = w;
        canvas.height = h;
        const ctx = canvas.getContext('2d');
        ctx.drawImage(img, 0, 0, w, h);
        let dataUrl = canvas.toDataURL('image/png');
        if (dataUrl.length > 165000) {
          dataUrl = canvas.toDataURL('image/webp', 0.88);
        }
        if (dataUrl.length > 165000) {
          ctx.fillStyle = '#FFFFFF';
          ctx.fillRect(0, 0, w, h);
          ctx.drawImage(img, 0, 0, w, h);
          dataUrl = canvas.toDataURL('image/jpeg', 0.82);
        }
        if (dataUrl.length > 175000) {
          reject(new Error('Logo image is still too large after resizing. Please try a simpler PNG or JPG logo.'));
          return;
        }
        resolve(dataUrl);
      };
      img.src = ev.target.result;
    };
    reader.readAsDataURL(file);
  });
}

function getClassAdminIds(cls = state.classroom) {
  if (!cls) return [];
  const raw = Array.isArray(cls.adminIds) ? cls.adminIds : [];
  const set = new Set(raw.filter((id) => typeof id === 'string' && id.trim().length > 0));
  if (typeof cls.createdBy === 'string' && cls.createdBy.trim().length > 0) {
    set.add(cls.createdBy);
  }
  return Array.from(set);
}

function isUidClassCreator(uid, cls = state.classroom) {
  return Boolean(uid && cls?.createdBy === uid);
}

function isUidClassAdmin(uid, cls = state.classroom) {
  return Boolean(uid && getClassAdminIds(cls).includes(uid));
}

function isCurrentUserAdmin() {
  return Boolean(state.user && isUidClassAdmin(state.user.uid));
}

function getClassSchoolName(cls = state.classroom) {
  if (!cls) return '';
  if (cls.schoolName && String(cls.schoolName).trim()) return String(cls.schoolName).trim();
  if (cls.classId === 'OAK-7B-2026') return 'Oakridge Middle School';
  return '';
}

function roleBadgeHtml(uid, { onDark = false, compact = false } = {}) {
  const creator = isUidClassCreator(uid);
  const admin = isUidClassAdmin(uid);
  const darkCls = onDark ? ' on-dark' : '';
  if (creator) {
    return `<span class="role-badge creator${darkCls}" title="Class Creator & Admin">${compact ? 'Admin' : '★ Creator · Admin'}</span>`;
  }
  if (admin) {
    return `<span class="role-badge admin${darkCls}" title="Class Admin">${compact ? 'Admin' : '🛡️ Admin'}</span>`;
  }
  return `<span class="role-badge participant${darkCls}" title="Class Participant">Participant</span>`;
}

function toast(msg, warn = false) {
  const el = document.createElement('div');
  el.className = `toast${warn ? ' warn' : ''}`;
  el.textContent = msg;
  document.getElementById('toast-region').appendChild(el);
  setTimeout(() => el.remove(), 3800);
}

function showAuthBanner(message, showBrowserLink = false) {
  const banner = document.getElementById('auth-error-banner');
  if (!message) {
    banner.classList.add('hidden');
    banner.textContent = '';
    return;
  }
  banner.textContent = '';
  const span = document.createElement('span');
  span.textContent = message + ' ';
  banner.appendChild(span);
  if (showBrowserLink || isEmbeddedPreview()) {
    const a = document.createElement('a');
    a.href = getStandaloneUrl();
    a.target = '_blank';
    a.rel = 'noopener noreferrer';
    a.style.fontWeight = '700';
    a.style.color = 'inherit';
    a.textContent = 'Open in Browser to Sign In →';
    banner.appendChild(a);
  }
  banner.classList.remove('hidden');
}

function openModal(title, html, onMount) {
  document.getElementById('modal-title').textContent = title;
  const body = document.getElementById('modal-body');
  body.innerHTML = html;
  document.getElementById('modal-backdrop').classList.remove('hidden');
  if (onMount) onMount(body);
}

function closeModal() {
  document.getElementById('modal-backdrop').classList.add('hidden');
  document.getElementById('modal-body').textContent = '';
}

function openDrawer() {
  document.getElementById('sidebar').classList.add('open');
  document.getElementById('drawer-backdrop').classList.add('open');
}

function closeDrawer() {
  document.getElementById('sidebar').classList.remove('open');
  document.getElementById('drawer-backdrop').classList.remove('open');
}

async function apiFetch(url, options = {}) {
  const user = auth.currentUser;
  if (!user) throw new Error('Please sign in with Google first.');
  const token = await user.getIdToken();
  const res = await fetch(url, {
    ...options,
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
      ...(options.headers || {})
    }
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data.error || `Request failed (${res.status})`);
  }
  return data;
}

async function ensureSignedIn() {
  if (auth.currentUser) return auth.currentUser;
  try {
    showAuthBanner('');
    const user = await signInWithGoogle();
    return user;
  } catch (err) {
    showAuthBanner(err.message || 'Sign-in failed.', Boolean(err.showBrowserLink));
    return null;
  }
}

function clearSubscriptions() {
  state.unsubs.forEach((fn) => { try { fn(); } catch {} });
  state.unsubs = [];
  if (state.heartbeatId) {
    clearInterval(state.heartbeatId);
    state.heartbeatId = null;
  }
}

async function touchPresence(online = true) {
  if (!state.user || !state.profile?.classId) return;
  try {
    const manualOffline = state.profile?.statusText === 'Offline';
    await updateDoc(doc(db, 'users', state.user.uid), {
      isOnline: Boolean(online) && !manualOffline,
      lastSeen: Date.now(),
      updatedAt: Date.now()
    });
  } catch (err) {
    console.warn('Presence heartbeat skipped:', err?.message || err);
  }
}

function attachClassSubscriptions(classId) {
  clearSubscriptions();
  if (!state.user || !classId) return;

  const classRef = doc(db, 'classes', classId);
  state.unsubs.push(onSnapshot(
    classRef,
    (snap) => {
      state.classroom = snap.exists() ? snap.data() : { classId, name: classId };
      renderChrome();
      renderClassRolesInModal();
      if (state.view === 'chat') renderActiveView();
    },
    (err) => handleFirestoreError(err, OperationType.GET, `classes/${classId}`)
  ));

  state.unsubs.push(onSnapshot(
    query(collection(db, 'users'), where('classId', '==', classId)),
    (snap) => {
      state.members = snap.docs.map((d) => ({ id: d.id, ...d.data() }))
        .sort((a, b) => Number(isMemberOnline(b)) - Number(isMemberOnline(a)) || (a.displayName || '').localeCompare(b.displayName || ''));
      renderChrome();
      renderClassRolesInModal();
      if (state.view === 'chat') renderActiveView();
    },
    (err) => handleFirestoreError(err, OperationType.LIST, 'users')
  ));

  state.unsubs.push(onSnapshot(
    query(collection(db, 'assignments'), where('classId', '==', classId)),
    (snap) => {
      state.assignments = snap.docs.map((d) => ({ id: d.id, ...d.data() }))
        .sort((a, b) => String(a.dueDate || '').localeCompare(String(b.dueDate || '')));
      renderChrome();
      if (state.view === 'calendar') renderActiveView();
    },
    (err) => handleFirestoreError(err, OperationType.LIST, 'assignments')
  ));

  state.unsubs.push(onSnapshot(
    query(collection(db, 'messages'), where('classId', '==', classId)),
    (snap) => {
      state.messages = snap.docs.map((d) => ({ id: d.id, ...d.data() }))
        .sort((a, b) => Number(a.createdAt || 0) - Number(b.createdAt || 0));
      renderChrome();
      if (state.view === 'chat') renderActiveView();
    },
    (err) => handleFirestoreError(err, OperationType.LIST, 'messages')
  ));

  state.unsubs.push(onSnapshot(
    query(collection(db, 'documents'), where('classId', '==', classId)),
    (snap) => {
      state.docs = snap.docs.map((d) => ({ id: d.id, ...d.data() }))
        .sort((a, b) => Number(b.updatedAt || 0) - Number(a.updatedAt || 0));
      if (!state.ui.activeDocId && state.docs[0]) state.ui.activeDocId = state.docs[0].id;
      renderChrome();
      if (state.view === 'docs') {
        const activeTextarea = document.activeElement?.id === 'doc-body-input' || document.activeElement?.id === 'doc-title-input';
        if (!activeTextarea) renderActiveView();
      }
    },
    (err) => handleFirestoreError(err, OperationType.LIST, 'documents')
  ));

  state.unsubs.push(onSnapshot(
    query(collection(db, 'whiteboards'), where('classId', '==', classId)),
    (snap) => {
      state.boards = snap.docs.map((d) => ({ id: d.id, ...d.data() }))
        .sort((a, b) => Number(b.updatedAt || 0) - Number(a.updatedAt || 0));
      if (!state.ui.activeBoardId && state.boards[0]) state.ui.activeBoardId = state.boards[0].id;
      if (state.view === 'whiteboard') renderActiveView();
    },
    (err) => handleFirestoreError(err, OperationType.LIST, 'whiteboards')
  ));

  state.unsubs.push(onSnapshot(
    query(collection(db, 'invitations'), where('ownerId', '==', state.user.uid)),
    (snap) => {
      state.invitations = snap.docs
        .map((d) => ({ id: d.id, ...d.data() }))
        .filter((inv) => inv.classId === classId)
        .sort((a, b) => Number(b.createdAt || 0) - Number(a.createdAt || 0));
      renderSentInvitesInModal();
    },
    (err) => handleFirestoreError(err, OperationType.LIST, 'invitations')
  ));

  touchPresence(true);
  state.heartbeatId = setInterval(() => touchPresence(true), 45000);
}

function renderChrome() {
  const signedIn = Boolean(state.user);
  const hasClass = Boolean(state.profile?.classId);
  const isAdmin = hasClass && isCurrentUserAdmin();
  const schoolName = hasClass ? getClassSchoolName() : '';
  const schoolLogoUrl = hasClass ? (state.classroom?.schoolLogoUrl || '') : '';

  document.getElementById('sb-auth-signed-out').classList.toggle('hidden', signedIn);
  document.getElementById('sb-auth-signed-in').classList.toggle('hidden', !signedIn);
  document.getElementById('btn-top-signin').classList.toggle('hidden', signedIn);
  document.getElementById('btn-top-settings').classList.toggle('hidden', !isAdmin);
  document.getElementById('btn-top-invite').classList.toggle('hidden', !hasClass);
  document.getElementById('btn-sb-invite').classList.toggle('hidden', !hasClass);
  const sbSettingsBtn = document.getElementById('btn-sb-settings');
  sbSettingsBtn.classList.toggle('hidden', !hasClass);
  sbSettingsBtn.textContent = isAdmin ? '⚙️ School & Admins' : '🏫 School & Roles';
  document.getElementById('btn-top-class').classList.toggle('hidden', !signedIn);
  document.getElementById('btn-top-upload').classList.toggle('hidden', !hasClass);
  document.getElementById('btn-top-api').classList.toggle('hidden', !hasClass);
  document.getElementById('btn-online-pill').classList.toggle('hidden', !hasClass);

  if (isEmbeddedPreview()) {
    document.getElementById('sb-iframe-fallback').classList.remove('hidden');
    document.getElementById('sb-open-browser-link').href = getStandaloneUrl();
  }

  // Customized school logo & school name in sidebar and topbar
  const sbBrandLogo = document.getElementById('sb-brand-logo');
  if (schoolLogoUrl) {
    sbBrandLogo.classList.add('has-logo');
    sbBrandLogo.innerHTML = `<img src="${esc(schoolLogoUrl)}" alt="${esc(schoolName || 'School')} logo">`;
  } else {
    sbBrandLogo.classList.remove('has-logo');
    sbBrandLogo.textContent = 'SC';
  }

  document.getElementById('sb-brand-title').textContent = schoolName || 'StudyCircle';

  const classLabel = state.classroom?.name
    ? `${state.classroom.name} · ${state.profile.classId}`
    : state.profile?.classId
      ? `Class ${state.profile.classId}`
      : 'Join with Class Code';
  document.getElementById('sb-class-label').textContent = classLabel;

  const topLogo = document.getElementById('topbar-school-logo');
  if (schoolLogoUrl) {
    topLogo.innerHTML = `<img src="${esc(schoolLogoUrl)}" alt="${esc(schoolName || 'School')} logo">`;
    topLogo.classList.remove('hidden');
  } else {
    topLogo.classList.add('hidden');
    topLogo.textContent = '';
  }

  const topSchoolBadge = document.getElementById('topbar-school-badge');
  if (schoolName) {
    topSchoolBadge.textContent = `🏫 ${schoolName}`;
    topSchoolBadge.title = `${schoolName} · ${state.classroom?.name || state.profile.classId}`;
    topSchoolBadge.classList.remove('hidden');
  } else {
    topSchoolBadge.classList.add('hidden');
    topSchoolBadge.textContent = '';
  }

  const footerBrand = document.getElementById('footer-brand-label');
  footerBrand.innerHTML = schoolName
    ? `<strong>${esc(schoolName)}</strong> · StudyCircle · Greek · Math · History · ELA · Science · Technology`
    : '<strong>StudyCircle</strong> · Greek · Math · History · ELA · Science · Technology';

  document.getElementById('badge-asg-count').textContent = String(state.assignments.length);
  document.getElementById('badge-chat-count').textContent = String(state.messages.length);
  document.getElementById('badge-doc-count').textContent = String(state.docs.length);

  if (signedIn) {
    const displayName = state.profile?.displayName || state.user.displayName || 'Student';
    const currentStatus = normalizeStatusText(state.profile?.statusText);
    const avatarUrl = state.profile?.avatarUrl || state.user.photoURL || '';
    const avatarColor = state.profile?.avatarColor || '#0D7377';

    document.getElementById('sb-user-name').textContent = displayName;
    const statusSel = document.getElementById('sb-user-status');
    statusSel.value = currentStatus;
    statusSel.disabled = !hasClass;
    const userDot = document.getElementById('sb-user-dot');
    const dotCls = presenceDotClass({ uid: state.user.uid, statusText: currentStatus, isOnline: currentStatus !== 'Offline', lastSeen: Date.now() });
    userDot.className = `presence-dot${dotCls ? ' ' + dotCls : ''}`;
    userDot.title = currentStatus;

    const sbAv = document.getElementById('sb-user-avatar');
    sbAv.style.background = avatarColor;
    sbAv.innerHTML = avatarUrl ? `<img src="${esc(avatarUrl)}" alt="Your avatar">` : esc(initials(displayName));

    const sbRole = document.getElementById('sb-user-role');
    if (hasClass) {
      const creator = isUidClassCreator(state.user.uid);
      sbRole.className = `role-badge on-dark ${creator ? 'creator' : isAdmin ? 'admin' : 'participant'}`;
      sbRole.textContent = isAdmin ? 'Admin' : 'Participant';
      sbRole.title = creator ? 'Class Creator & Admin' : isAdmin ? 'Class Admin' : 'Class Participant';
    } else {
      sbRole.className = 'role-badge on-dark hidden';
    }
  }

  const onlineMembers = state.members.filter(isMemberOnline);
  document.getElementById('sb-online-count').textContent = `${onlineMembers.length} online`;
  document.getElementById('top-online-label').textContent = `${onlineMembers.length} online`;

  const onlineList = document.getElementById('sidebar-online-list');
  if (!hasClass) {
    onlineList.innerHTML = '<div class="online-empty">Sign in and enter a class code to see classmates online.</div>';
  } else if (!state.members.length) {
    onlineList.innerHTML = '<div class="online-empty">Share your class code to invite classmates!</div>';
  } else {
    onlineList.innerHTML = state.members.map((m) => {
      const isMe = state.user && m.uid === state.user.uid;
      const memberIsAdmin = isUidClassAdmin(m.uid);
      const effStatus = getMemberEffectiveStatus(m);
      const dotCls = presenceDotClass(m);
      return `
        <div class="online-person">
          <div class="avatar-wrap">
            ${avatarHtml(m, 'sm')}
            <span class="presence-dot${dotCls ? ' ' + dotCls : ''}" title="${esc(effStatus)}"></span>
          </div>
          <div style="min-width:0;flex:1">
            <div class="row" style="gap:5px;flex-wrap:nowrap">
              <div class="ellipsis" style="font-weight:600">${esc(m.displayName)}${isMe ? ' (You)' : ''}</div>
              ${memberIsAdmin ? roleBadgeHtml(m.uid, { onDark: true, compact: true }) : ''}
            </div>
            <div class="ellipsis" style="font-size:.7rem;color:var(--on-dark-muted)">${esc(effStatus)}</div>
          </div>
        </div>
      `;
    }).join('');
  }

  const footerHint = document.getElementById('footer-class-hint');
  footerHint.textContent = hasClass
    ? `Active Class Code: ${state.profile.classId} — share this code so classmates can join!`
    : 'Sign in with Google and enter a special class code (try OAK-7B-2026) to start collaborating.';
}

function navigate(view) {
  state.view = view;
  closeDrawer();
  renderAll();
  window.scrollTo({ top: 0, behavior: 'smooth' });
}

function renderAll() {
  const meta = VIEW_META[state.view] || VIEW_META.calendar;
  document.getElementById('topbar-title').textContent = meta[0];
  document.getElementById('topbar-sub').textContent = meta[1];
  document.querySelectorAll('.nav-btn[data-view], .mobile-nav-btn[data-view]').forEach((b) => {
    b.classList.toggle('active', b.dataset.view === state.view);
  });
  renderChrome();
  renderActiveView();
}

function renderSignedOutWelcome() {
  const main = document.getElementById('app-main');
  main.innerHTML = `
    <div class="stack-md">
      ${INVITE_CODE_FROM_URL ? `
        <div class="callout info" role="status">
          <strong>✉️ You're invited to join class <span class="mono">${esc(INVITE_CODE_FROM_URL)}</span>!</strong>
          Sign in with Google below and your class code will be pre-filled automatically.
        </div>
      ` : ''}
      <section class="hero-banner">
        <div>
          <h2>Collaborate with Your Class in One Organized Space</h2>
          <p>Share homework deadlines across Greek, Math, History, ELA, Science, and Technology—upload assignments or sync from classroom feeds, chat live with online classmates, edit shared study docs, and draw together on the whiteboard.</p>
        </div>
        <div class="row">
          <button type="button" id="hero-signin-btn" class="btn btn-on-dark">${INVITE_CODE_FROM_URL ? `Sign in with Google to Join ${esc(INVITE_CODE_FROM_URL)} →` : 'Sign in with Google to Join a Class →'}</button>
        </div>
      </section>

      <div class="grid-3">
        <article class="card">
          <h3 class="section-title" style="margin-bottom:6px">📅 Shared Class Calendar</h3>
          <p class="field-hint">Track homework across all 6 subjects. Students can upload assignments directly or pull updates from classroom APIs.</p>
          <div class="row" style="margin-top:10px">${SUBJECTS.map(subjectPill).join('')}</div>
        </article>
        <article class="card">
          <h3 class="section-title" style="margin-bottom:6px">💬 Live Class Chat &amp; Presence</h3>
          <p class="field-hint">See which classmates are online right now with their custom uploaded avatars, and talk in subject channels.</p>
        </article>
        <article class="card">
          <h3 class="section-title" style="margin-bottom:6px">📝 Shared Docs &amp; 🎨 Whiteboard</h3>
          <p class="field-hint">Co-edit formatted study notes and sketch fraction bars, science webs, or technology flowcharts together in real time.</p>
        </article>
      </div>
    </div>
  `;
  document.getElementById('hero-signin-btn').onclick = () => ensureSignedIn();
}

function renderNeedsClassSetup() {
  const main = document.getElementById('app-main');
  const defaultName = state.user?.displayName || 'Student';
  main.innerHTML = `
    <div class="stack-md" style="max-width:760px;margin:0 auto">
      ${INVITE_CODE_FROM_URL ? `
        <div class="callout info" role="status">
          <strong>✉️ Invite Link Detected:</strong> Your class code <strong class="mono">${esc(INVITE_CODE_FROM_URL)}</strong> is ready to join!
        </div>
      ` : ''}
      <section class="card card-featured">
        <h2 class="section-title" style="font-size:1.3rem;margin-bottom:6px">Welcome, ${esc(defaultName)}! Join or Create Your Class</h2>
        <p class="field-hint" style="margin-bottom:14px">${INVITE_CODE_FROM_URL
          ? `Click below to join class <strong class="mono">${esc(INVITE_CODE_FROM_URL)}</strong> and upload your avatar photo.`
          : 'Enter your class\'s special join code (try <strong>OAK-7B-2026</strong> to explore Class 7B right away) or create a brand-new class code to share with classmates. You can also upload your avatar photo!'}</p>
        <button type="button" id="btn-open-class-setup" class="btn btn-primary">${INVITE_CODE_FROM_URL ? `🔑 Join Class ${esc(INVITE_CODE_FROM_URL)} & Upload Avatar` : '🔑 Enter Class Code & Upload Avatar'}</button>
      </section>
    </div>
  `;
  document.getElementById('btn-open-class-setup').onclick = () => openClassAndProfileModal('join');
}

function renderActiveView() {
  if (!state.user) {
    renderSignedOutWelcome();
    return;
  }
  if (!state.profile?.classId) {
    renderNeedsClassSetup();
    return;
  }
  if (state.view === 'calendar') renderCalendarView();
  else if (state.view === 'chat') renderChatView();
  else if (state.view === 'docs') renderDocsView();
  else if (state.view === 'whiteboard') renderWhiteboardView();
}

/* ================= CLASS CODE SIGNUP & AVATAR UPLOAD MODAL ================= */
function openClassAndProfileModal(initialTab = 'join') {
  const p = state.profile || {};
  const u = state.user || {};
  let activeTab = initialTab;
  let pendingAvatar = p.avatarUrl || u.photoURL || '';
  let pendingColor = p.avatarColor || '#0D7377';
  let pendingSchoolLogo = '';

  openModal(
    p.classId ? 'Your Profile, Avatar & Class Code' : 'Join or Create a Class',
    `
      <div class="stack-md">
        <div class="tabs">
          <button type="button" class="tab-btn ${activeTab === 'join' ? 'active' : ''}" data-ptab="join">🔑 Join by Class Code</button>
          <button type="button" class="tab-btn ${activeTab === 'create' ? 'active' : ''}" data-ptab="create">✨ Create New Class</button>
          ${p.classId ? `<button type="button" class="tab-btn ${activeTab === 'profile' ? 'active' : ''}" data-ptab="profile">👤 Edit Profile / Avatar</button>` : ''}
        </div>

        <form id="profile-class-form" class="stack-sm">
          <div class="field">
            <label for="pf-name">Display Name (visible to classmates)</label>
            <input id="pf-name" class="input" maxlength="40" value="${esc(p.displayName || u.displayName || '')}" placeholder="e.g., Nora P." required>
          </div>

          <div class="field">
            <label>Your Avatar Photo</label>
            <div class="avatar-picker-row">
              <div id="pf-av-preview" class="avatar lg"></div>
              <div class="stack-sm" style="flex:1">
                <div class="row">
                  <label for="pf-av-file" class="btn btn-sm btn-secondary" style="cursor:pointer">📷 Upload Photo</label>
                  <input id="pf-av-file" type="file" accept="image/*" class="sr-only">
                  <button type="button" id="pf-av-clear" class="btn btn-sm btn-ghost">Use Initials</button>
                </div>
                <div class="row" id="pf-colors">${PRESET_COLORS.map((c) => `<button type="button" class="preset-avatar-btn" data-pcol="${c}" style="background:${c}" aria-label="Color ${c}">●</button>`).join('')}</div>
              </div>
            </div>
          </div>

          <div class="field">
            <label for="pf-status">Status</label>
            <select id="pf-status" class="select">
              ${STATUS_OPTIONS.map((st) =>
                `<option value="${esc(st)}" ${normalizeStatusText(p.statusText) === st ? 'selected' : ''}>${esc(st)}</option>`
              ).join('')}
            </select>
          </div>

          <div id="pf-join-fields" class="field ${activeTab !== 'join' ? 'hidden' : ''}">
            <label for="pf-join-code">Special Class Code</label>
            <input id="pf-join-code" class="input mono" maxlength="20" value="${esc(p.classId || INVITE_CODE_FROM_URL || 'OAK-7B-2026')}" placeholder="e.g., OAK-7B-2026">
            <span class="field-hint">${INVITE_CODE_FROM_URL && !p.classId ? `Pre-filled from your friend's invite link (<strong>${esc(INVITE_CODE_FROM_URL)}</strong>).` : 'Use <strong>OAK-7B-2026</strong> for the starter Class 7B workspace, or enter a code shared by a classmate.'}</span>
          </div>

          <div id="pf-create-fields" class="stack-sm ${activeTab !== 'create' ? 'hidden' : ''}">
            <div class="field">
              <label for="pf-new-school">School Name</label>
              <input id="pf-new-school" class="input" maxlength="80" placeholder="e.g., Oakridge Middle School">
            </div>
            <div class="field">
              <label for="pf-new-name">Class Name</label>
              <input id="pf-new-name" class="input" maxlength="60" placeholder="e.g., Grade 7 Homeroom B">
            </div>
            <div class="field">
              <label for="pf-new-code">Custom Class Code (optional)</label>
              <input id="pf-new-code" class="input mono" maxlength="20" placeholder="Leave blank to auto-generate (e.g., ROOM-7B-2026)">
            </div>
            <div class="field">
              <label>School Logo (optional — customizable anytime by Class Admins)</label>
              <div class="avatar-picker-row">
                <div id="pf-new-logo-preview" class="logo-preview-box">SC</div>
                <div class="stack-sm" style="flex:1">
                  <div class="row">
                    <label for="pf-new-logo-file" class="btn btn-sm btn-secondary" style="cursor:pointer">🏫 Upload School Logo</label>
                    <input id="pf-new-logo-file" type="file" accept="image/*" class="sr-only">
                    <button type="button" id="pf-new-logo-clear" class="btn btn-sm btn-ghost">Remove</button>
                  </div>
                  <span class="field-hint">PNG, JPG, or WebP crest/logo. As the creator, you become a <strong>Class Admin</strong> and can designate other classmates as Admins too.</span>
                </div>
              </div>
            </div>
          </div>

          <div id="pf-error" class="callout danger hidden"></div>
          <div class="row-between" style="margin-top:6px">
            <button type="button" id="pf-cancel" class="btn btn-secondary">Cancel</button>
            <button type="submit" id="pf-submit" class="btn btn-primary">Save &amp; Continue</button>
          </div>
        </form>
      </div>
    `,
    () => {
      const syncPreview = () => {
        const el = document.getElementById('pf-av-preview');
        const nm = document.getElementById('pf-name').value.trim() || 'ST';
        el.style.background = pendingColor;
        el.innerHTML = pendingAvatar ? `<img src="${esc(pendingAvatar)}" alt="Avatar preview">` : esc(initials(nm));
        document.querySelectorAll('[data-pcol]').forEach((b) => b.classList.toggle('active', !pendingAvatar && b.dataset.pcol === pendingColor));
      };
      const syncLogoPreview = () => {
        const el = document.getElementById('pf-new-logo-preview');
        if (!el) return;
        el.innerHTML = pendingSchoolLogo ? `<img src="${esc(pendingSchoolLogo)}" alt="School logo preview">` : 'SC';
      };
      syncPreview();
      syncLogoPreview();

      document.querySelectorAll('[data-ptab]').forEach((btn) => {
        btn.onclick = () => {
          activeTab = btn.dataset.ptab;
          document.querySelectorAll('[data-ptab]').forEach((b) => b.classList.toggle('active', b.dataset.ptab === activeTab));
          document.getElementById('pf-join-fields').classList.toggle('hidden', activeTab !== 'join');
          document.getElementById('pf-create-fields').classList.toggle('hidden', activeTab !== 'create');
        };
      });

      document.getElementById('pf-name').oninput = syncPreview;
      document.getElementById('pf-av-clear').onclick = () => { pendingAvatar = ''; syncPreview(); };
      document.querySelectorAll('[data-pcol]').forEach((b) => {
        b.onclick = () => { pendingColor = b.dataset.pcol; pendingAvatar = ''; syncPreview(); };
      });
      document.getElementById('pf-av-file').onchange = async (e) => {
        const file = e.target.files?.[0];
        if (!file) return;
        try {
          pendingAvatar = await resizeAvatarFile(file);
          syncPreview();
          toast('Avatar photo ready to save!');
        } catch (err) {
          toast(err.message, true);
        }
      };

      document.getElementById('pf-new-logo-clear').onclick = () => { pendingSchoolLogo = ''; syncLogoPreview(); };
      document.getElementById('pf-new-logo-file').onchange = async (e) => {
        const file = e.target.files?.[0];
        if (!file) return;
        try {
          pendingSchoolLogo = await resizeLogoFile(file);
          syncLogoPreview();
          toast('School logo ready!');
        } catch (err) {
          toast(err.message, true);
        }
      };

      document.getElementById('pf-cancel').onclick = closeModal;
      document.getElementById('profile-class-form').onsubmit = async (e) => {
        e.preventDefault();
        const errBox = document.getElementById('pf-error');
        const submitBtn = document.getElementById('pf-submit');
        errBox.classList.add('hidden');

        const displayName = document.getElementById('pf-name').value.trim();
        const statusText = normalizeStatusText(document.getElementById('pf-status').value);
        if (!displayName) return;

        submitBtn.disabled = true;
        submitBtn.textContent = 'Saving...';

        try {
          if (activeTab === 'profile' && state.profile?.classId) {
            await updateDoc(doc(db, 'users', state.user.uid), {
              displayName,
              avatarUrl: pendingAvatar,
              avatarColor: pendingColor,
              statusText,
              isOnline: statusText !== 'Offline',
              lastSeen: Date.now(),
              updatedAt: Date.now()
            });
            closeModal();
            toast('Profile & avatar updated!');
          } else if (activeTab === 'create') {
            const schoolName = document.getElementById('pf-new-school').value.trim();
            const className = document.getElementById('pf-new-name').value.trim();
            const classCode = document.getElementById('pf-new-code').value.trim().toUpperCase();
            const res = await apiFetch('/api/classes/create', {
              method: 'POST',
              body: JSON.stringify({
                schoolName,
                schoolLogoUrl: pendingSchoolLogo,
                className,
                classCode,
                displayName,
                avatarUrl: pendingAvatar,
                avatarColor: pendingColor,
                statusText
              })
            });
            closeModal();
            toast(`Created ${res.name} at ${res.schoolName} (${res.classId})! You are a Class Admin.`);
          } else {
            const classCode = document.getElementById('pf-join-code').value.trim().toUpperCase();
            const res = await apiFetch('/api/classes/join', {
              method: 'POST',
              body: JSON.stringify({ classCode, displayName, avatarUrl: pendingAvatar, avatarColor: pendingColor, statusText })
            });
            closeModal();
            toast(`Joined ${res.name} (${res.classId})!`);
          }
        } catch (err) {
          errBox.textContent = err.message || 'Could not save profile.';
          errBox.classList.remove('hidden');
        } finally {
          submitBtn.disabled = false;
          submitBtn.textContent = 'Save & Continue';
        }
      };
    }
  );
}

/* ================= 1. SHARED CALENDAR VIEW ================= */
function getCalendarWindowDates() {
  const today = new Date();
  const start = new Date(today);
  start.setDate(today.getDate() - today.getDay());
  const days = [];
  for (let i = 0; i < 14; i++) {
    const d = new Date(start);
    d.setDate(start.getDate() + i);
    const iso = d.toISOString().slice(0, 10);
    const label = d.toLocaleDateString(undefined, { weekday: 'short', day: 'numeric' });
    days.push({ iso, label, isToday: iso === today.toISOString().slice(0, 10) });
  }
  return days;
}

function renderCalendarView() {
  const completedSet = new Set(state.profile?.completedAssignmentIds || []);
  const filtered = state.assignments.filter((a) => {
    const okSubj = state.ui.calSubject === 'All' || a.subject === state.ui.calSubject;
    const okSrc = state.ui.calSource === 'All' || a.sourceType === state.ui.calSource;
    return okSubj && okSrc;
  });

  const days = getCalendarWindowDates();
  const calHtml = `
    <div class="calendar-grid">
      ${['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].map((d) => `<div class="cal-day-header">${d}</div>`).join('')}
      ${days.map((d) => {
        const items = filtered.filter((a) => a.dueDate === d.iso);
        return `
          <div class="cal-cell ${d.isToday ? 'today' : ''}">
            <div class="cal-date">${esc(d.label)}${d.isToday ? ' · Today' : ''}</div>
            ${items.map((a) => `
              <button type="button" class="cal-event s-${esc(a.subject)}" data-open-asg="${esc(a.id)}" title="${esc(a.title)}">
                ${completedSet.has(a.id) ? '✓ ' : ''}<strong>${esc(a.subject)}:</strong> ${esc(a.title.length > 26 ? a.title.slice(0, 24) + '…' : a.title)}
              </button>
            `).join('')}
          </div>
        `;
      }).join('')}
    </div>
  `;

  const listHtml = filtered.length
    ? `<div class="stack-sm">${filtered.map((a) => {
        const done = completedSet.has(a.id);
        return `
          <article class="item-card clickable ${done ? 'completed' : ''}" data-open-asg="${esc(a.id)}">
            <div class="row-between" style="margin-bottom:6px">
              <div class="row">
                ${subjectPill(a.subject)}
                <span class="source-pill ${a.sourceType === 'api' ? 'api' : 'upload'}">${a.sourceType === 'api' ? '⚡ ' : '📤 '}${esc(a.sourceLabel)}</span>
                ${done ? '<span class="source-pill done">✓ Done</span>' : ''}
              </div>
              <span class="mono field-hint">Due ${esc(a.dueDate)}</span>
            </div>
            <div class="row-between">
              <div><strong>${esc(a.title)}</strong><div class="field-hint" style="margin-top:2px">${esc(a.details)}</div></div>
              <span class="btn btn-sm btn-secondary">Open →</span>
            </div>
          </article>
        `;
      }).join('')}</div>`
    : '<div class="callout">No assignments match those filters yet. Upload one or pull from a classroom API!</div>';

  const main = document.getElementById('app-main');
  main.innerHTML = `
    <div class="stack-md">
      <section class="card card-featured">
        <div class="row-between" style="margin-bottom:12px">
          <div class="row">
            <button type="button" class="btn btn-sm ${state.ui.calMode === 'calendar' ? 'btn-primary' : 'btn-secondary'}" data-cm="calendar">📅 Calendar View</button>
            <button type="button" class="btn btn-sm ${state.ui.calMode === 'list' ? 'btn-primary' : 'btn-secondary'}" data-cm="list">📋 List View</button>
          </div>
          <div class="row">
            <button type="button" class="chip ${state.ui.calSource === 'All' ? 'active' : ''}" data-csrc="All">All Sources</button>
            <button type="button" class="chip ${state.ui.calSource === 'upload' ? 'active' : ''}" data-csrc="upload">📤 Student Uploads</button>
            <button type="button" class="chip ${state.ui.calSource === 'api' ? 'active' : ''}" data-csrc="api">⚡ Pulled via API</button>
          </div>
        </div>
        <div class="chip-bar" role="group" aria-label="Filter by subject">
          ${['All', ...SUBJECTS].map((sub) => `
            <button type="button" class="chip ${state.ui.calSubject === sub ? 'active' : ''}" data-csub="${sub}">
              ${sub !== 'All' ? `<span class="subject-dot subj-${sub}"></span>` : ''}${sub}
            </button>
          `).join('')}
        </div>
      </section>
      <section class="card">${state.ui.calMode === 'calendar' ? calHtml : listHtml}</section>
    </div>
  `;

  main.querySelectorAll('[data-cm]').forEach((b) => { b.onclick = () => { state.ui.calMode = b.dataset.cm; renderActiveView(); }; });
  main.querySelectorAll('[data-csub]').forEach((b) => { b.onclick = () => { state.ui.calSubject = b.dataset.csub; renderActiveView(); }; });
  main.querySelectorAll('[data-csrc]').forEach((b) => { b.onclick = () => { state.ui.calSource = b.dataset.csrc; renderActiveView(); }; });
  main.querySelectorAll('[data-open-asg]').forEach((el) => { el.onclick = () => openAssignmentDetailModal(el.dataset.openAsg); });
}

function openUploadAssignmentModal() {
  const defaultDue = new Date(Date.now() + 2 * 86400000).toISOString().slice(0, 10);
  openModal(
    'Upload Assignment to Class Calendar',
    `
      <form id="up-asg-form" class="stack-sm">
        <div class="grid-2">
          <div class="field"><label for="ua-subj">Subject</label><select id="ua-subj" class="select">${SUBJECTS.map((s) => `<option>${s}</option>`).join('')}</select></div>
          <div class="field"><label for="ua-due">Due Date</label><input id="ua-due" class="input" type="date" value="${defaultDue}" required></div>
        </div>
        <div class="field"><label for="ua-title">Assignment Title</label><input id="ua-title" class="input" maxlength="120" placeholder="e.g., Greek Verb Practice Sheet #4" required></div>
        <div class="field"><label for="ua-file">Attach Worksheet File Metadata (Optional)</label><input id="ua-file" class="input" type="file"></div>
        <div class="field"><label for="ua-details">Instructions / Notes for Classmates</label><textarea id="ua-details" class="textarea" maxlength="1200" placeholder="Pages, questions, or helpful notes..." required></textarea></div>
        <div class="row-between">
          <button type="button" class="btn btn-secondary" id="ua-cancel">Cancel</button>
          <button type="submit" class="btn btn-primary" id="ua-submit">Upload to Calendar</button>
        </div>
      </form>
    `,
    () => {
      document.getElementById('ua-cancel').onclick = closeModal;
      document.getElementById('up-asg-form').onsubmit = async (e) => {
        e.preventDefault();
        const user = await ensureSignedIn();
        if (!user || !state.profile?.classId) return;
        const f = document.getElementById('ua-file').files?.[0];
        const btn = document.getElementById('ua-submit');
        btn.disabled = true;
        try {
          await addDoc(collection(db, 'assignments'), {
            classId: state.profile.classId,
            ownerId: user.uid,
            subject: document.getElementById('ua-subj').value,
            title: document.getElementById('ua-title').value.trim(),
            dueDate: document.getElementById('ua-due').value,
            details: document.getElementById('ua-details').value.trim(),
            sourceType: 'upload',
            sourceLabel: `Uploaded by ${state.profile.displayName}`,
            fileName: f ? f.name.slice(0, 120) : '',
            fileSizeKb: f ? Math.max(1, Math.round(f.size / 1024)) : 0,
            docId: '',
            createdAt: Date.now()
          });
          closeModal();
          toast('Assignment uploaded to your class calendar!');
          navigate('calendar');
        } catch (err) {
          handleFirestoreError(err, OperationType.CREATE, 'assignments');
        } finally {
          btn.disabled = false;
        }
      };
    }
  );
}

function openApiPullModal() {
  const PROVIDER_GUIDES = {
    'Google Classroom': {
      badge: 'Google Classroom',
      placeholder: 'Optional: paste a public .ics link or Google Apps Script JSON URL',
      steps: [
        '<strong>Fastest (Recommended):</strong> Click <strong>Connect Google Classroom Calendar</strong> below. StudyCircle connects directly to your Google Calendar (read-only) so you can pick any of your Google Classroom class calendars—even when Google hides <em>Settings and sharing</em> for student accounts!',
        '<strong>Why you don\'t see "Settings and sharing":</strong> For students, Google Classroom calendars are read-only, so the 3-dot menu (<strong>⋮</strong>) only shows <em>Settings</em> and hides the secret iCal URL.',
        '<strong>Alternative (.ics file upload):</strong> In Google Calendar, click the top-right <strong>⚙️ Settings</strong> → <strong>Import &amp; export</strong> → <strong>Export</strong> to download a <code>.zip</code> of your calendars, unzip it, and upload the class <code>.ics</code> file below.'
      ]
    },
    Schoology: {
      badge: 'Schoology',
      placeholder: 'https://app.schoology.com/calendar/feed/ical/...ics (or webcal:// / JSON feed)',
      steps: [
        'Sign in to <strong>Schoology</strong> and click <strong>Calendar</strong> in the top navigation bar.',
        'At the bottom left of the calendar, click <strong>Share Calendar</strong> (gear/export icon) and toggle <strong>Enable Calendar Sharing</strong> on.',
        'Copy the <strong>iCal feed link</strong> (<code>webcal://...</code> or <code>https://...ics</code>) — or download the <code>.ics</code> file and upload it below.',
        'Paste the URL (or upload the <code>.ics</code> file), choose a fallback subject, and click <strong>Pull Assignments Now</strong> (or leave blank to sync sample Schoology assignments).'
      ]
    }
  };

  const renderGuideHtml = (prov) => {
    const g = PROVIDER_GUIDES[prov] || PROVIDER_GUIDES['Google Classroom'];
    return `
      <div style="font-weight:700;margin-bottom:6px">📘 How to pull assignments from ${esc(g.badge)}</div>
      <ol style="margin:0;padding-left:18px;display:flex;flex-direction:column;gap:4px;font-size:.83rem">
        ${g.steps.map((st) => `<li>${st}</li>`).join('')}
      </ol>
    `;
  };

  let loadedCalendars = [];
  let pendingIcsContent = '';
  let pendingIcsFileName = '';

  openModal(
    'Pull Assignments via API (Google Classroom & Schoology)',
    `
      <form id="api-pull-form" class="stack-sm">
        <div class="grid-2">
          <div class="field">
            <label for="api-provider">Source Platform</label>
            <select id="api-provider" class="select">
              <option value="Google Classroom">Google Classroom</option>
              <option value="Schoology">Schoology</option>
            </select>
          </div>
          <div class="field">
            <label for="api-default-subj">Fallback Subject (if auto-detect is unsure)</label>
            <select id="api-default-subj" class="select">
              ${SUBJECTS.map((s) => `<option value="${s}" ${s === 'Math' ? 'selected' : ''}>${s}</option>`).join('')}
            </select>
          </div>
        </div>

        <div id="api-guide-box" class="callout info">${renderGuideHtml('Google Classroom')}</div>

        <div id="api-gcal-section" class="item-card stack-sm" style="background:#F8FAFC">
          <div class="row-between">
            <div>
              <strong style="font-size:.92rem">Direct Google Classroom Sync</strong>
              <div class="field-hint">Pulls directly from your Google Classroom calendars via Google Calendar API (read-only).</div>
            </div>
            <button type="button" id="api-gcal-connect" class="gsi-material-button">
              ${googleGIconSvg()}
              <span>Connect Google Classroom Calendar</span>
            </button>
          </div>
          <div id="api-gcal-picker-wrap" class="stack-sm hidden">
            <div class="field">
              <label for="api-gcal-select">Choose Your Google Classroom Calendar</label>
              <select id="api-gcal-select" class="select"></select>
            </div>
            <div class="row-between">
              <span id="api-gcal-hint" class="field-hint">Pulls assignments from the past 7 days through the next 60 days.</span>
              <button type="button" id="api-gcal-import" class="btn btn-sm btn-primary">📥 Import from Selected Calendar</button>
            </div>
          </div>
        </div>

        <div class="field">
          <label for="api-ics-file">Or Upload Exported <code>.ics</code> Calendar File</label>
          <div class="row">
            <label for="api-ics-file" class="btn btn-sm btn-secondary" style="cursor:pointer">📂 Choose .ics File</label>
            <input id="api-ics-file" type="file" accept=".ics,text/calendar" class="sr-only">
            <span id="api-ics-status" class="field-hint">No file selected</span>
          </div>
        </div>

        <div class="field">
          <label for="api-url">Or Paste Feed URL (<code>webcal://</code> / <code>.ics</code> or JSON <code>https://</code>)</label>
          <input id="api-url" class="input" type="text" placeholder="${esc(PROVIDER_GUIDES['Google Classroom'].placeholder)}">
          <span class="field-hint">Leave blank (with no file selected) to try built-in sample items for the selected platform.</span>
        </div>

        <div id="api-err" class="callout danger hidden" role="alert"></div>
        <div class="row-between">
          <button type="button" class="btn btn-secondary" id="api-cancel">Cancel</button>
          <button type="submit" class="btn btn-blue" id="api-go">🔄 Pull Assignments Now</button>
        </div>
      </form>
    `,
    () => {
      const providerSel = document.getElementById('api-provider');
      const guideBox = document.getElementById('api-guide-box');
      const gcalSection = document.getElementById('api-gcal-section');
      const urlInput = document.getElementById('api-url');
      const errEl = document.getElementById('api-err');

      const showErr = (msg) => {
        errEl.textContent = msg;
        errEl.classList.remove('hidden');
      };

      providerSel.onchange = () => {
        const prov = providerSel.value;
        guideBox.innerHTML = renderGuideHtml(prov);
        urlInput.placeholder = (PROVIDER_GUIDES[prov] || PROVIDER_GUIDES['Google Classroom']).placeholder;
        gcalSection.classList.toggle('hidden', prov !== 'Google Classroom');
        errEl.classList.add('hidden');
      };

      document.getElementById('api-ics-file').onchange = async (e) => {
        const file = e.target.files?.[0];
        const statusEl = document.getElementById('api-ics-status');
        if (!file) {
          pendingIcsContent = '';
          pendingIcsFileName = '';
          statusEl.textContent = 'No file selected';
          return;
        }
        try {
          pendingIcsContent = await file.text();
          pendingIcsFileName = file.name;
          statusEl.textContent = `Ready: ${file.name}`;
          errEl.classList.add('hidden');
        } catch {
          pendingIcsContent = '';
          statusEl.textContent = 'Could not read file';
        }
      };

      const gcalConnectBtn = document.getElementById('api-gcal-connect');
      gcalConnectBtn.onclick = async () => {
        errEl.classList.add('hidden');
        if (!isGmailApiConfigured()) {
          showErr('Google OAuth Client ID is not configured on this deployment.');
          return;
        }
        gcalConnectBtn.disabled = true;
        gcalConnectBtn.innerHTML = `${googleGIconSvg()}<span>Connecting...</span>`;
        try {
          loadedCalendars = await listGoogleCalendars();
          if (!loadedCalendars.length) {
            showErr('No calendars were found on this Google account.');
            return;
          }
          const sel = document.getElementById('api-gcal-select');
          sel.innerHTML = loadedCalendars.map((c) => {
            const isGroup = String(c.id || '').includes('@group.calendar.google.com');
            const label = `${c.summary || c.id}${isGroup ? ' (Class / Group Calendar)' : c.primary ? ' (Primary)' : ''}`;
            return `<option value="${esc(c.id)}">${esc(label)}</option>`;
          }).join('');
          document.getElementById('api-gcal-picker-wrap').classList.remove('hidden');
          toast(`Loaded ${loadedCalendars.length} Google calendar${loadedCalendars.length === 1 ? '' : 's'}! Pick your class calendar below.`);
        } catch (err) {
          showErr(err.message || 'Could not connect to Google Calendar. If you see access_denied, make sure your account is listed as a Test User.');
        } finally {
          gcalConnectBtn.disabled = false;
          gcalConnectBtn.innerHTML = `${googleGIconSvg()}<span>Connect Google Classroom Calendar</span>`;
        }
      };

      const gcalImportBtn = document.getElementById('api-gcal-import');
      gcalImportBtn.onclick = async () => {
        const calId = document.getElementById('api-gcal-select').value;
        const calObj = loadedCalendars.find((c) => c.id === calId);
        if (!calId) return;
        errEl.classList.add('hidden');
        gcalImportBtn.disabled = true;
        gcalImportBtn.textContent = 'Importing...';
        try {
          const events = await fetchGoogleCalendarEvents(calId, { daysBack: 7, daysAhead: 60 });
          const items = events
            .filter((ev) => ev && ev.status !== 'cancelled' && ev.summary)
            .map((ev) => {
              const rawStart = ev.start?.date || ev.start?.dateTime || ev.end?.date || ev.end?.dateTime || '';
              const dueDate = /^\d{4}-\d{2}-\d{2}/.test(rawStart)
                ? rawStart.slice(0, 10)
                : new Date(Date.now() + 3 * 86400000).toISOString().slice(0, 10);
              return {
                title: String(ev.summary).trim().slice(0, 120),
                dueDate,
                details: String(ev.description || `Synced from Google Classroom calendar "${calObj?.summary || 'Class'}".`).trim().slice(0, 1200)
              };
            });

          if (!items.length) {
            showErr(`No assignments or events found in "${calObj?.summary || calId}" for the next 60 days.`);
            return;
          }

          const data = await apiFetch(`/api/classes/${encodeURIComponent(state.profile.classId)}/pull-assignments`, {
            method: 'POST',
            body: JSON.stringify({
              provider: 'Google Classroom',
              defaultSubject: document.getElementById('api-default-subj').value,
              calendarName: calObj?.summary || '',
              items
            })
          });
          closeModal();
          toast(data.message || 'Imported assignments from Google Classroom!');
          navigate('calendar');
        } catch (err) {
          showErr(err.message || 'Could not import events from that calendar.');
        } finally {
          gcalImportBtn.disabled = false;
          gcalImportBtn.textContent = '📥 Import from Selected Calendar';
        }
      };

      document.getElementById('api-cancel').onclick = closeModal;
      document.getElementById('api-pull-form').onsubmit = async (e) => {
        e.preventDefault();
        const btn = document.getElementById('api-go');
        errEl.classList.add('hidden');
        btn.disabled = true;
        btn.textContent = 'Syncing...';
        try {
          const data = await apiFetch(`/api/classes/${encodeURIComponent(state.profile.classId)}/pull-assignments`, {
            method: 'POST',
            body: JSON.stringify({
              provider: providerSel.value,
              defaultSubject: document.getElementById('api-default-subj').value,
              icsContent: pendingIcsContent || undefined,
              calendarName: pendingIcsFileName || undefined,
              feedUrl: pendingIcsContent ? '' : urlInput.value.trim()
            })
          });
          closeModal();
          toast(data.message || 'Assignments synced!');
          navigate('calendar');
        } catch (err) {
          showErr(err.message);
        } finally {
          btn.disabled = false;
          btn.textContent = '🔄 Pull Assignments Now';
        }
      };
    }
  );
}

function openAssignmentDetailModal(asgId) {
  const asg = state.assignments.find((x) => x.id === asgId);
  if (!asg) return;
  const completed = new Set(state.profile?.completedAssignmentIds || []);
  const isDone = completed.has(asg.id);
  const isOwner = state.user && asg.ownerId === state.user.uid;
  const canDelete = isOwner || isCurrentUserAdmin();

  openModal(
    asg.title,
    `
      <div class="stack-md">
        <div class="row">
          ${subjectPill(asg.subject)}
          <span class="source-pill ${asg.sourceType === 'api' ? 'api' : 'upload'}">${asg.sourceType === 'api' ? '⚡ ' : '📤 '}${esc(asg.sourceLabel)}</span>
          <span class="mono field-hint">Due ${esc(asg.dueDate)}</span>
        </div>
        <div class="item-card" style="background:#F8FAFC">${esc(asg.details)}</div>
        ${asg.fileName ? `<div class="field-hint">📎 ${esc(asg.fileName)}${asg.fileSizeKb ? ` (${asg.fileSizeKb} KB)` : ''}</div>` : ''}
        <div class="row">
          <button type="button" class="btn btn-sm ${isDone ? 'btn-secondary' : 'btn-primary'}" id="ad-done">${isDone ? '✓ Completed (My Tracker)' : 'Mark My Work Complete'}</button>
          <button type="button" class="btn btn-sm btn-secondary" id="ad-doc">📝 Open / Create Shared Doc</button>
          <button type="button" class="btn btn-sm btn-secondary" id="ad-wb">🎨 Whiteboard Together</button>
          <button type="button" class="btn btn-sm btn-secondary" id="ad-chat">💬 Chat in #${esc(asg.subject)}</button>
          ${canDelete ? '<button type="button" class="btn btn-sm btn-danger" id="ad-del" style="margin-left:auto">Delete</button>' : ''}
        </div>
      </div>
    `,
    () => {
      document.getElementById('ad-done').onclick = async () => {
        if (isDone) completed.delete(asg.id);
        else completed.add(asg.id);
        try {
          await updateDoc(doc(db, 'users', state.user.uid), {
            completedAssignmentIds: Array.from(completed),
            updatedAt: Date.now()
          });
          closeModal();
          toast(isDone ? 'Marked in progress.' : 'Marked complete!');
        } catch (err) {
          handleFirestoreError(err, OperationType.UPDATE, `users/${state.user.uid}`);
        }
      };

      document.getElementById('ad-doc').onclick = async () => {
        const existing = asg.docId ? state.docs.find((d) => d.id === asg.docId) : null;
        if (existing) {
          state.ui.activeDocId = existing.id;
          closeModal();
          navigate('docs');
          return;
        }
        try {
          const ref = await addDoc(collection(db, 'documents'), {
            classId: state.profile.classId,
            ownerId: state.user.uid,
            subject: asg.subject,
            title: `${asg.title} — Shared Notes`,
            content: `## ${asg.title}\n- ${asg.details}\n- Add our class study notes below!`,
            updatedByUid: state.user.uid,
            updatedByName: state.profile.displayName,
            updatedAt: Date.now(),
            history: [{ time: Date.now(), author: state.profile.displayName, note: 'Created from calendar assignment' }]
          });
          if (isOwner) {
            await updateDoc(doc(db, 'assignments', asg.id), { docId: ref.id });
          }
          state.ui.activeDocId = ref.id;
          closeModal();
          navigate('docs');
        } catch (err) {
          handleFirestoreError(err, OperationType.CREATE, 'documents');
        }
      };

      document.getElementById('ad-wb').onclick = () => {
        closeModal();
        navigate('whiteboard');
      };

      document.getElementById('ad-chat').onclick = () => {
        state.ui.activeChannel = asg.subject;
        closeModal();
        navigate('chat');
      };

      const delBtn = document.getElementById('ad-del');
      if (delBtn) {
        delBtn.onclick = async () => {
          try {
            await deleteDoc(doc(db, 'assignments', asg.id));
            closeModal();
            toast('Assignment removed.');
          } catch (err) {
            handleFirestoreError(err, OperationType.DELETE, `assignments/${asg.id}`);
          }
        };
      }
    }
  );
}

/* ================= 2. INTERACTIVE CLASS CHAT ================= */
function renderChatView() {
  const ch = state.ui.activeChannel;
  const msgs = state.messages.filter((m) => m.channel === ch);
  const onlineCount = state.members.filter(isMemberOnline).length;

  const main = document.getElementById('app-main');
  main.innerHTML = `
    <div class="chat-layout">
      <aside class="card">
        <h2 class="section-title" style="margin-bottom:10px">Channels</h2>
        <div class="stack-sm">
          ${CHANNELS.map((c) => {
            const count = state.messages.filter((m) => m.channel === c).length;
            return `
              <button type="button" class="channel-btn ${c === ch ? 'active' : ''}" data-ch="${esc(c)}">
                <span># ${esc(c.toLowerCase().replace(/\s+/g, '-'))}</span>
                <span class="mono field-hint">${count}</span>
              </button>
            `;
          }).join('')}
        </div>
      </aside>

      <section class="card card-featured stack-sm">
        <div class="row-between">
          <div class="row">
            <h2 class="section-title"># ${esc(ch.toLowerCase().replace(/\s+/g, '-'))}</h2>
            ${ch !== 'All Class' ? subjectPill(ch) : `<span class="source-pill done">${esc(state.profile.classId)}</span>`}
          </div>
          <span class="field-hint">${msgs.length} message${msgs.length === 1 ? '' : 's'}</span>
        </div>

        <div id="chat-feed" class="chat-feed">
          ${msgs.length ? msgs.map((m) => {
            const isMe = state.user && m.ownerId === state.user.uid;
            return `
              <div class="chat-row ${isMe ? 'me' : ''}">
                ${avatarHtml(m, 'sm')}
                <div class="chat-bubble">
                  <div class="chat-meta"><strong>${esc(m.authorName)}</strong> · ${esc(formatTime(m.createdAt))}</div>
                  <div>${esc(m.text)}</div>
                </div>
              </div>
            `;
          }).join('') : `<div class="callout">No messages in #${esc(ch.toLowerCase())} yet — start the conversation!</div>`}
        </div>

        <form id="chat-form" class="row" style="gap:8px">
          <input id="chat-input" class="input" maxlength="500" placeholder="Message #${esc(ch.toLowerCase())}..." style="flex:1" required>
          <button type="submit" class="btn btn-primary">Send</button>
        </form>
      </section>

      <aside class="card">
        <div class="row-between" style="margin-bottom:10px">
          <h2 class="section-title">Online</h2>
          <span class="source-pill done">${onlineCount} active</span>
        </div>
        <div class="stack-sm">
          ${state.members.map((m) => {
            const memberIsAdmin = isUidClassAdmin(m.uid);
            const effStatus = getMemberEffectiveStatus(m);
            const dotCls = presenceDotClass(m);
            return `
              <div class="row" style="font-size:.84rem;flex-wrap:nowrap">
                <div class="avatar-wrap">
                  ${avatarHtml(m, 'sm')}
                  <span class="presence-dot on-light${dotCls ? ' ' + dotCls : ''}" title="${esc(effStatus)}"></span>
                </div>
                <div style="min-width:0;flex:1">
                  <div class="row" style="gap:5px;flex-wrap:nowrap">
                    <strong class="ellipsis" style="line-height:1.2">${esc(m.displayName)}</strong>
                    ${memberIsAdmin ? roleBadgeHtml(m.uid, { compact: true }) : ''}
                  </div>
                  <span class="field-hint ellipsis" style="display:block">${esc(effStatus)}</span>
                </div>
              </div>
            `;
          }).join('')}
        </div>
      </aside>
    </div>
  `;

  const feed = document.getElementById('chat-feed');
  feed.scrollTop = feed.scrollHeight;

  main.querySelectorAll('[data-ch]').forEach((b) => { b.onclick = () => { state.ui.activeChannel = b.dataset.ch; renderActiveView(); }; });

  document.getElementById('chat-form').onsubmit = async (e) => {
    e.preventDefault();
    const input = document.getElementById('chat-input');
    const text = input.value.trim();
    if (!text) return;
    input.value = '';
    try {
      await addDoc(collection(db, 'messages'), {
        classId: state.profile.classId,
        channel: ch,
        ownerId: state.user.uid,
        authorName: state.profile.displayName,
        authorColor: state.profile.avatarColor || '#0D7377',
        authorAvatar: state.profile.avatarUrl || '',
        text,
        createdAt: Date.now()
      });
    } catch (err) {
      handleFirestoreError(err, OperationType.CREATE, 'messages');
    }
  };
}

/* ================= 3. COLLABORATIVE SHARED DOCS ================= */
function renderDocsView() {
  const filtered = state.docs.filter((d) => state.ui.docSubject === 'All' || d.subject === state.ui.docSubject);
  const activeDoc = state.docs.find((d) => d.id === state.ui.activeDocId) || filtered[0] || state.docs[0];
  if (activeDoc) state.ui.activeDocId = activeDoc.id;

  const main = document.getElementById('app-main');
  main.innerHTML = `
    <div class="stack-md">
      <section class="card">
        <div class="row-between">
          <div class="chip-bar">
            ${['All', ...SUBJECTS].map((sub) => `
              <button type="button" class="chip ${state.ui.docSubject === sub ? 'active' : ''}" data-dsub="${sub}">${sub}</button>
            `).join('')}
          </div>
          <button type="button" class="btn btn-sm btn-primary" id="btn-new-doc">+ New Shared Doc</button>
        </div>
      </section>

      <div class="workspace-split">
        <aside class="card">
          <div class="stack-sm">
            ${filtered.length ? filtered.map((d) => `
              <button type="button" class="doc-item ${activeDoc && d.id === activeDoc.id ? 'active' : ''}" data-sel-doc="${esc(d.id)}">
                <div class="row-between" style="margin-bottom:4px">${subjectPill(d.subject)}<span class="field-hint">${esc(formatTime(d.updatedAt))}</span></div>
                <strong style="display:block;font-size:.9rem">${esc(d.title)}</strong>
                <span class="field-hint">Last edited by ${esc(d.updatedByName)}</span>
              </button>
            `).join('') : '<div class="field-hint">No shared docs in this subject yet.</div>'}
          </div>
        </aside>

        <section class="card card-featured">
          ${activeDoc ? `
            <div class="stack-md">
              <div class="row-between">
                <div class="row">${subjectPill(activeDoc.subject)}<span class="source-pill done">Live Class Doc</span></div>
                <button type="button" class="btn btn-sm btn-ghost" id="btn-doc-hist">🕒 History (${(activeDoc.history || []).length})</button>
              </div>

              <input id="doc-title-input" class="input" maxlength="120" style="font-size:1.12rem;font-weight:700" value="${esc(activeDoc.title)}">

              ${state.ui.showDocHistory ? `
                <div class="callout">
                  <strong>Recent Edits</strong>
                  <ul style="margin:6px 0 0;padding-left:18px">
                    ${(activeDoc.history || []).slice(0, 8).map((h) => `<li style="font-size:.84rem"><strong>${esc(h.author)}</strong> (${esc(formatTime(h.time))}): ${esc(h.note)}</li>`).join('')}
                  </ul>
                </div>
              ` : ''}

              <div class="row">
                <button type="button" class="chip" data-dfmt="## Section Heading">+ Heading</button>
                <button type="button" class="chip" data-dfmt="- New bullet point">+ Bullet</button>
                <button type="button" class="chip" data-dfmt="**important idea**">+ Bold</button>
                <button type="button" class="chip" data-dfmt="\`formula or code\`">+ Formula/Code</button>
              </div>

              <div class="doc-editor-grid">
                <div class="field">
                  <label for="doc-body-input">Shared Editor</label>
                  <textarea id="doc-body-input" class="textarea" maxlength="25000" style="min-height:260px">${esc(activeDoc.content)}</textarea>
                </div>
                <div class="field">
                  <label>Formatted Preview</label>
                  <div id="doc-safe-preview" class="doc-preview"></div>
                </div>
              </div>

              <div class="row-between">
                <span class="field-hint">Last saved by ${esc(activeDoc.updatedByName)} · ${esc(formatTime(activeDoc.updatedAt))}</span>
                <button type="button" class="btn btn-primary" id="btn-save-doc">💾 Save Changes for Class</button>
              </div>
            </div>
          ` : '<div class="callout">Create your class\'s first shared document to collaborate together!</div>'}
        </section>
      </div>
    </div>
  `;

  const preview = document.getElementById('doc-safe-preview');
  const bodyInput = document.getElementById('doc-body-input');
  if (preview && bodyInput && activeDoc) {
    renderSafeDoc(preview, activeDoc.content);
    bodyInput.oninput = () => renderSafeDoc(preview, bodyInput.value);
  }

  main.querySelectorAll('[data-dsub]').forEach((b) => { b.onclick = () => { state.ui.docSubject = b.dataset.dsub; renderActiveView(); }; });
  main.querySelectorAll('[data-sel-doc]').forEach((b) => { b.onclick = () => { state.ui.activeDocId = b.dataset.selDoc; state.ui.showDocHistory = false; renderActiveView(); }; });

  const histBtn = document.getElementById('btn-doc-hist');
  if (histBtn) histBtn.onclick = () => { state.ui.showDocHistory = !state.ui.showDocHistory; renderActiveView(); };

  main.querySelectorAll('[data-dfmt]').forEach((b) => {
    b.onclick = () => {
      bodyInput.value += '\n' + b.dataset.dfmt;
      renderSafeDoc(preview, bodyInput.value);
      bodyInput.focus();
    };
  });

  const saveBtn = document.getElementById('btn-save-doc');
  if (saveBtn && activeDoc) {
    saveBtn.onclick = async () => {
      saveBtn.disabled = true;
      try {
        const nextHistory = [{ time: Date.now(), author: state.profile.displayName, note: 'Updated shared notes' }, ...(activeDoc.history || [])].slice(0, 20);
        await updateDoc(doc(db, 'documents', activeDoc.id), {
          title: document.getElementById('doc-title-input').value.trim() || activeDoc.title,
          content: bodyInput.value,
          updatedByUid: state.user.uid,
          updatedByName: state.profile.displayName,
          updatedAt: Date.now(),
          history: nextHistory
        });
        toast('Shared document saved live for classmates!');
      } catch (err) {
        handleFirestoreError(err, OperationType.UPDATE, `documents/${activeDoc.id}`);
      } finally {
        saveBtn.disabled = false;
      }
    };
  }

  document.getElementById('btn-new-doc').onclick = () => {
    openModal(
      'Create Shared Class Document',
      `
        <form id="nd-form" class="stack-sm">
          <div class="field"><label for="nd-subj">Subject</label><select id="nd-subj" class="select">${SUBJECTS.map((s) => `<option>${s}</option>`).join('')}</select></div>
          <div class="field"><label for="nd-title">Document Title</label><input id="nd-title" class="input" maxlength="120" placeholder="e.g., History Athens vs. Sparta Notes" required></div>
          <div class="field"><label for="nd-body">Starter Notes</label><textarea id="nd-body" class="textarea" placeholder="## Key Ideas&#10;- Write notes together..."></textarea></div>
          <div class="row-between"><button type="button" class="btn btn-secondary" id="nd-c">Cancel</button><button type="submit" class="btn btn-primary">Create Doc</button></div>
        </form>
      `,
      () => {
        document.getElementById('nd-c').onclick = closeModal;
        document.getElementById('nd-form').onsubmit = async (e) => {
          e.preventDefault();
          try {
            const ref = await addDoc(collection(db, 'documents'), {
              classId: state.profile.classId,
              ownerId: state.user.uid,
              subject: document.getElementById('nd-subj').value,
              title: document.getElementById('nd-title').value.trim(),
              content: document.getElementById('nd-body').value.trim() || `## Notes\n- Started by ${state.profile.displayName}`,
              updatedByUid: state.user.uid,
              updatedByName: state.profile.displayName,
              updatedAt: Date.now(),
              history: [{ time: Date.now(), author: state.profile.displayName, note: 'Created document' }]
            });
            state.ui.activeDocId = ref.id;
            closeModal();
            toast('Created shared document!');
          } catch (err) {
            handleFirestoreError(err, OperationType.CREATE, 'documents');
          }
        };
      }
    );
  };
}

/* ================= 4. REAL-TIME COLLABORATIVE WHITEBOARD ================= */
function drawTemplate(ctx, width, height, template) {
  ctx.fillStyle = '#FFFFFF';
  ctx.fillRect(0, 0, width, height);
  ctx.strokeStyle = '#EEF2F6';
  ctx.lineWidth = 1;
  for (let x = 30; x < width; x += 30) { ctx.beginPath(); ctx.moveTo(x, 0); ctx.lineTo(x, height); ctx.stroke(); }
  for (let y = 30; y < height; y += 30) { ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(width, y); ctx.stroke(); }

  if (template === 'fractions') {
    ctx.font = 'bold 20px sans-serif'; ctx.fillStyle = '#0F172A'; ctx.fillText('Math Model: 3/4 ÷ 1/8 = 6 brackets', 40, 44);
    for (let i = 0; i < 4; i++) {
      ctx.fillStyle = i < 3 ? '#DBEAFE' : '#F8FAFC'; ctx.strokeStyle = '#2563EB'; ctx.lineWidth = 2;
      ctx.fillRect(40 + i * 160, 82, 160, 54); ctx.strokeRect(40 + i * 160, 82, 160, 54);
      ctx.fillStyle = '#1E3A8A'; ctx.font = '15px sans-serif'; ctx.fillText('1/4', 108 + i * 160, 114);
    }
    for (let i = 0; i < 8; i++) {
      ctx.fillStyle = i < 6 ? '#E0F2F3' : '#F8FAFC'; ctx.strokeStyle = '#0D7377';
      ctx.fillRect(40 + i * 80, 178, 80, 54); ctx.strokeRect(40 + i * 80, 178, 80, 54);
      ctx.fillStyle = '#09585B'; ctx.fillText('1/8', 66 + i * 80, 210);
    }
  } else if (template === 'foodweb') {
    ctx.font = 'bold 20px sans-serif'; ctx.fillStyle = '#0F172A'; ctx.fillText('Science: Pond Food Web (Arrows → Eater)', 40, 44);
    const box = (x, y, t, s, f, st) => {
      ctx.fillStyle = f; ctx.strokeStyle = st; ctx.lineWidth = 2;
      ctx.fillRect(x, y, 175, 56); ctx.strokeRect(x, y, 175, 56);
      ctx.fillStyle = '#0F172A'; ctx.font = 'bold 14px sans-serif'; ctx.fillText(t, x + 12, y + 24);
      ctx.fillStyle = '#475569'; ctx.font = '12px sans-serif'; ctx.fillText(s, x + 12, y + 43);
    };
    box(44, 305, 'Algae & Duckweed', 'Producers (10,000 u)', '#DCFCE7', '#059669');
    box(280, 220, 'Mayfly Larvae', 'Primary (1,000 u)', '#DBEAFE', '#2563EB');
    box(520, 145, 'Bullfrogs', 'Secondary (100 u)', '#FEF3C7', '#D97706');
    box(755, 75, 'Great Blue Heron', 'Tertiary (10 u)', '#FEECE8', '#E0523D');
    ctx.strokeStyle = '#0D7377'; ctx.lineWidth = 2.5;
    [[219, 320, 280, 255], [455, 235, 520, 180], [695, 160, 755, 112]].forEach((p) => {
      ctx.beginPath(); ctx.moveTo(p[0], p[1]); ctx.lineTo(p[2], p[3]); ctx.stroke();
    });
  } else if (template === 'tech') {
    ctx.font = 'bold 20px sans-serif'; ctx.fillStyle = '#0F172A'; ctx.fillText('Technology: Quiz Timer If / Else Flowchart', 40, 44);
    const box = (x, y, w, h, t, f, st) => {
      ctx.fillStyle = f; ctx.strokeStyle = st; ctx.lineWidth = 2;
      ctx.fillRect(x, y, w, h); ctx.strokeRect(x, y, w, h);
      ctx.fillStyle = '#0F172A'; ctx.font = 'bold 14px sans-serif'; ctx.fillText(t, x + 14, y + 32);
    };
    box(60, 120, 180, 52, 'Start Timer (60s)', '#E0F2FE', '#0284C7');
    box(320, 120, 210, 52, 'Is secondsLeft > 0 ?', '#FEF3C7', '#D97706');
    box(620, 80, 240, 52, 'YES → Subtract 1 sec', '#DCFCE7', '#059669');
    box(620, 190, 240, 52, 'NO → Show "Time\'s Up!"', '#FEECE8', '#E0523D');
    ctx.strokeStyle = '#334155'; ctx.lineWidth = 2;
    [[240, 146, 320, 146], [530, 135, 620, 106], [530, 158, 620, 216]].forEach((p) => {
      ctx.beginPath(); ctx.moveTo(p[0], p[1]); ctx.lineTo(p[2], p[3]); ctx.stroke();
    });
  }
}

function drawStroke(ctx, s) {
  ctx.save();
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  if (s.tool === 'text') {
    ctx.font = 'bold 18px sans-serif';
    ctx.fillStyle = s.color || '#0F172A';
    ctx.fillText(String(s.text || '').slice(0, 80), s.x1 || 0, s.y1 || 0);
  } else if (s.tool === 'pen' || s.tool === 'eraser') {
    const pts = Array.isArray(s.points) ? s.points : [];
    if (pts.length > 1) {
      ctx.strokeStyle = s.tool === 'eraser' ? '#FFFFFF' : (s.color || '#2563EB');
      ctx.lineWidth = s.tool === 'eraser' ? (s.size || 4) * 4 : (s.size || 4);
      ctx.beginPath();
      ctx.moveTo(pts[0].x, pts[0].y);
      for (let i = 1; i < pts.length; i++) ctx.lineTo(pts[i].x, pts[i].y);
      ctx.stroke();
    }
  } else {
    ctx.strokeStyle = s.color || '#2563EB';
    ctx.lineWidth = s.size || 4;
    ctx.beginPath();
    if (s.tool === 'line') {
      ctx.moveTo(s.x1, s.y1); ctx.lineTo(s.x2, s.y2);
    } else if (s.tool === 'rect') {
      ctx.strokeRect(s.x1, s.y1, s.x2 - s.x1, s.y2 - s.y1);
    } else if (s.tool === 'circle') {
      ctx.arc(s.x1, s.y1, Math.hypot(s.x2 - s.x1, s.y2 - s.y1), 0, Math.PI * 2);
    }
    ctx.stroke();
  }
  ctx.restore();
}

function renderWhiteboardView() {
  const activeBoard = state.boards.find((b) => b.id === state.ui.activeBoardId) || state.boards[0];
  if (activeBoard) state.ui.activeBoardId = activeBoard.id;
  const colors = ['#0F172A', '#2563EB', '#0D7377', '#D97706', '#E0523D', '#059669', '#4F46E5'];

  const main = document.getElementById('app-main');
  main.innerHTML = `
    <div class="stack-md">
      <section class="card card-featured">
        <div class="row-between" style="margin-bottom:10px">
          <div>
            <h2 class="section-title">${esc(activeBoard ? activeBoard.title : 'Collaborative Whiteboard')}</h2>
            <p class="field-hint" style="margin:0">Every stroke syncs live across classmates in <strong>${esc(state.profile.classId)}</strong>${activeBoard ? ` · Last updated by ${esc(activeBoard.updatedByName)}` : ''}.</p>
          </div>
          <div class="row">
            <select id="wb-picker" class="select" style="width:auto;min-width:190px">
              ${state.boards.map((b) => `<option value="${esc(b.id)}" ${activeBoard && b.id === activeBoard.id ? 'selected' : ''}>${esc(b.subject + ': ' + b.title)}</option>`).join('')}
            </select>
            <button type="button" class="btn btn-sm btn-primary" id="btn-new-board">+ New Board</button>
          </div>
        </div>

        <div class="wb-toolbar">
          ${[['pen', '✏️ Pen'], ['eraser', '🧽 Eraser'], ['text', '🔤 Text'], ['line', '╱ Line'], ['rect', '▭ Box'], ['circle', '◯ Circle']].map((t) =>
            `<button type="button" class="wb-btn ${state.ui.wbTool === t[0] ? 'active' : ''}" data-wt="${t[0]}">${t[1]}</button>`
          ).join('')}
          ${colors.map((c) =>
            `<button type="button" class="swatch ${state.ui.wbColor === c ? 'active' : ''}" data-wc="${c}" style="background:${c}" aria-label="Color ${c}"></button>`
          ).join('')}
          <select id="wb-size" class="select" style="width:auto;padding:4px 8px;font-size:.8rem">
            <option value="2" ${state.ui.wbSize === 2 ? 'selected' : ''}>Thin</option>
            <option value="4" ${state.ui.wbSize === 4 ? 'selected' : ''}>Medium</option>
            <option value="8" ${state.ui.wbSize === 8 ? 'selected' : ''}>Bold</option>
          </select>
          <button type="button" class="wb-btn" id="wb-undo">↩ Undo</button>
          <button type="button" class="wb-btn" id="wb-clear">🗑 Clear</button>
          <button type="button" class="wb-btn" data-tpl="blank">⬜ Blank</button>
          <button type="button" class="wb-btn" data-tpl="fractions">🍰 Fractions</button>
          <button type="button" class="wb-btn" data-tpl="foodweb">🐸 Food Web</button>
          <button type="button" class="wb-btn" data-tpl="tech">💻 Flowchart</button>
        </div>

        <div class="wb-wrap">
          <canvas id="wb-canvas" width="980" height="430" aria-label="Shared collaborative drawing board"></canvas>
        </div>
      </section>
    </div>
  `;

  document.getElementById('wb-picker').onchange = (e) => {
    state.ui.activeBoardId = e.target.value;
    renderActiveView();
  };

  document.getElementById('btn-new-board').onclick = () => {
    openModal(
      'Create New Shared Whiteboard',
      `
        <form id="nwb-f" class="stack-sm">
          <div class="field"><label for="nwb-s">Subject</label><select id="nwb-s" class="select">${SUBJECTS.map((s) => `<option>${s}</option>`).join('')}</select></div>
          <div class="field"><label for="nwb-t">Board Title</label><input id="nwb-t" class="input" maxlength="100" placeholder="e.g., Math Ratios Sketch" required></div>
          <div class="field"><label for="nwb-tpl">Starter Template</label><select id="nwb-tpl" class="select"><option value="blank">Blank Grid</option><option value="fractions">Math Fractions Model</option><option value="foodweb">Science Pond Food Web</option><option value="tech">Technology Flowchart</option></select></div>
          <div class="row-between"><button type="button" class="btn btn-secondary" id="nwb-c">Cancel</button><button type="submit" class="btn btn-primary">Create Board</button></div>
        </form>
      `,
      () => {
        document.getElementById('nwb-c').onclick = closeModal;
        document.getElementById('nwb-f').onsubmit = async (e) => {
          e.preventDefault();
          try {
            const ref = await addDoc(collection(db, 'whiteboards'), {
              classId: state.profile.classId,
              ownerId: state.user.uid,
              subject: document.getElementById('nwb-s').value,
              title: document.getElementById('nwb-t').value.trim(),
              template: document.getElementById('nwb-tpl').value,
              strokes: [],
              updatedByUid: state.user.uid,
              updatedByName: state.profile.displayName,
              updatedAt: Date.now()
            });
            state.ui.activeBoardId = ref.id;
            closeModal();
            toast('Shared whiteboard created!');
          } catch (err) {
            handleFirestoreError(err, OperationType.CREATE, 'whiteboards');
          }
        };
      }
    );
  };

  if (!activeBoard) return;

  const cv = document.getElementById('wb-canvas');
  const ctx = cv.getContext('2d');
  const strokes = Array.isArray(activeBoard.strokes) ? activeBoard.strokes.slice() : [];

  const redrawAll = () => {
    drawTemplate(ctx, cv.width, cv.height, activeBoard.template || 'blank');
    strokes.forEach((st) => drawStroke(ctx, st));
  };
  redrawAll();

  const persistBoard = async (nextStrokes, nextTemplate = activeBoard.template) => {
    try {
      await updateDoc(doc(db, 'whiteboards', activeBoard.id), {
        template: nextTemplate || 'blank',
        strokes: nextStrokes.slice(-400),
        updatedByUid: state.user.uid,
        updatedByName: state.profile.displayName,
        updatedAt: Date.now()
      });
    } catch (err) {
      handleFirestoreError(err, OperationType.UPDATE, `whiteboards/${activeBoard.id}`);
    }
  };

  let drawing = false;
  let currentStroke = null;
  const getPos = (e) => {
    const r = cv.getBoundingClientRect();
    const cx = e.touches ? e.touches[0].clientX : e.clientX;
    const cy = e.touches ? e.touches[0].clientY : e.clientY;
    return {
      x: Math.round(((cx - r.left) / r.width) * cv.width),
      y: Math.round(((cy - r.top) / r.height) * cv.height)
    };
  };

  const startDraw = (e) => {
    const p = getPos(e);
    if (state.ui.wbTool === 'text') {
      const txt = window.prompt('Enter text to place on the shared whiteboard:');
      if (txt && txt.trim()) {
        strokes.push({ tool: 'text', color: state.ui.wbColor, x1: p.x, y1: p.y, text: txt.trim().slice(0, 80) });
        redrawAll();
        persistBoard(strokes);
      }
      return;
    }
    drawing = true;
    if (state.ui.wbTool === 'pen' || state.ui.wbTool === 'eraser') {
      currentStroke = { tool: state.ui.wbTool, color: state.ui.wbColor, size: state.ui.wbSize, points: [p] };
    } else {
      currentStroke = { tool: state.ui.wbTool, color: state.ui.wbColor, size: state.ui.wbSize, x1: p.x, y1: p.y, x2: p.x, y2: p.y };
    }
  };

  const moveDraw = (e) => {
    if (!drawing || !currentStroke) return;
    e.preventDefault();
    const p = getPos(e);
    if (currentStroke.points) {
      const prev = currentStroke.points[currentStroke.points.length - 1];
      if (Math.hypot(p.x - prev.x, p.y - prev.y) >= 4) {
        currentStroke.points.push(p);
      }
    } else {
      currentStroke.x2 = p.x;
      currentStroke.y2 = p.y;
    }
    redrawAll();
    drawStroke(ctx, currentStroke);
  };

  const endDraw = () => {
    if (!drawing || !currentStroke) return;
    drawing = false;
    strokes.push(currentStroke);
    currentStroke = null;
    redrawAll();
    persistBoard(strokes);
  };

  cv.onmousedown = startDraw;
  cv.onmousemove = moveDraw;
  window.onmouseup = endDraw;
  cv.ontouchstart = startDraw;
  cv.ontouchmove = moveDraw;
  cv.ontouchend = endDraw;

  main.querySelectorAll('[data-wt]').forEach((b) => {
    b.onclick = () => { state.ui.wbTool = b.dataset.wt; renderActiveView(); };
  });
  main.querySelectorAll('[data-wc]').forEach((b) => {
    b.onclick = () => { state.ui.wbColor = b.dataset.wc; renderActiveView(); };
  });
  document.getElementById('wb-size').onchange = (e) => { state.ui.wbSize = Number(e.target.value) || 4; };
  document.getElementById('wb-undo').onclick = () => {
    if (!strokes.length) return;
    strokes.pop();
    redrawAll();
    persistBoard(strokes);
  };
  document.getElementById('wb-clear').onclick = () => {
    strokes.length = 0;
    redrawAll();
    persistBoard(strokes);
  };
  main.querySelectorAll('[data-tpl]').forEach((b) => {
    b.onclick = () => {
      persistBoard(strokes, b.dataset.tpl);
    };
  });
}

/* ================= INVITE FRIENDS (EMAIL NOTIFICATION & CLASS CODE) ================= */
function buildInviteContent(toEmail = '', note = '') {
  const classId = state.profile?.classId || '';
  const className = (state.classroom?.name || `Class ${classId}`).slice(0, 60);
  const schoolName = getClassSchoolName();
  const classWithSchool = schoolName && !className.toLowerCase().includes(schoolName.toLowerCase())
    ? `${className} (${schoolName})`
    : className;
  const inviterName = state.profile?.displayName || state.user?.displayName || 'Your classmate';
  const inviteUrl = `${window.location.origin}/?code=${encodeURIComponent(classId)}`;
  const cleanNote = String(note || '').trim().slice(0, 240);
  const subject = `Join ${classWithSchool} on StudyCircle (Code: ${classId})`;

  const lines = [
    'Hi!',
    '',
    `${inviterName} invited you to join ${classWithSchool} on StudyCircle so we can share our homework calendar, chat live, edit study docs, and whiteboard together.`
  ];
  if (cleanNote) {
    lines.push('', `Message from ${inviterName}: "${cleanNote}"`);
  }
  lines.push(
    '',
    ...(schoolName ? [`School: ${schoolName}`] : []),
    `Special Class Code: ${classId}`,
    `Join Link: ${inviteUrl}`,
    '',
    'How to join:',
    '1. Open the Join Link above and sign in with Google.',
    `2. Confirm the class code (${classId}) and upload your avatar photo!`
  );

  const bodyText = lines.join('\n');
  const cleanTo = String(toEmail || '').trim().toLowerCase();
  const gmailWebUrl = `https://mail.google.com/mail/?view=cm&fs=1&to=${encodeURIComponent(cleanTo)}&su=${encodeURIComponent(subject)}&body=${encodeURIComponent(bodyText)}`;
  const mailtoUrl = `mailto:${encodeURIComponent(cleanTo)}?subject=${encodeURIComponent(subject)}&body=${encodeURIComponent(bodyText)}`;

  return { classId, className, schoolName, inviterName, inviteUrl, cleanTo, cleanNote, subject, bodyText, gmailWebUrl, mailtoUrl };
}

async function copyTextSafe(text, successMsg) {
  try {
    await navigator.clipboard.writeText(text);
    toast(successMsg);
  } catch {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    try {
      document.execCommand('copy');
      toast(successMsg);
    } catch {
      toast('Copy failed — please select and copy the text manually.', true);
    }
    ta.remove();
  }
}

async function recordInvitation(inviteeEmail, note, deliveryMethod) {
  if (!state.user || !state.profile?.classId) return;
  const className = (state.classroom?.name || `Class ${state.profile.classId}`).slice(0, 60);
  await addDoc(collection(db, 'invitations'), {
    classId: state.profile.classId,
    className,
    ownerId: state.user.uid,
    inviterName: state.profile.displayName,
    inviteeEmail: String(inviteeEmail).trim().toLowerCase(),
    note: String(note || '').trim().slice(0, 240),
    status: 'pending',
    deliveryMethod,
    createdAt: Date.now()
  });
}

function renderSentInvitesInModal() {
  const container = document.getElementById('invite-sent-list');
  const countEl = document.getElementById('invite-sent-count');
  if (countEl) countEl.textContent = `${state.invitations.length} sent`;
  if (!container) return;
  if (!state.invitations.length) {
    container.innerHTML = '<div class="field-hint">No friend invitations sent yet. Enter a classmate\'s email above to send them your class code!</div>';
    return;
  }

  const methodLabels = {
    gmail_api: 'Sent via Gmail',
    email_link: 'Email Compose',
    copied_link: 'Copied Link'
  };

  container.innerHTML = state.invitations.map((inv) => {
    const accepted = inv.status === 'accepted';
    return `
      <div class="item-card row-between" style="padding:10px 12px">
        <div style="min-width:0">
          <div class="row" style="gap:6px">
            <strong class="ellipsis">${esc(inv.inviteeEmail)}</strong>
            <span class="source-pill ${accepted ? 'done' : 'upload'}">${accepted ? '✓ Joined Class' : 'Pending'}</span>
            <span class="field-hint">${esc(methodLabels[inv.deliveryMethod] || 'Invited')}</span>
          </div>
          ${inv.note ? `<div class="field-hint ellipsis" style="margin-top:2px">"${esc(inv.note)}"</div>` : ''}
        </div>
        <button type="button" class="btn btn-sm btn-ghost" data-del-invite="${esc(inv.id)}" aria-label="Remove invitation for ${esc(inv.inviteeEmail)}">Remove</button>
      </div>
    `;
  }).join('');

  container.querySelectorAll('[data-del-invite]').forEach((btn) => {
    btn.onclick = async () => {
      const id = btn.dataset.delInvite;
      try {
        await deleteDoc(doc(db, 'invitations', id));
        toast('Invitation removed.');
      } catch (err) {
        handleFirestoreError(err, OperationType.DELETE, `invitations/${id}`);
      }
    };
  });
}

function openConfirmGmailSendModal(toEmail, note) {
  const info = buildInviteContent(toEmail, note);
  const apiReady = isGmailApiConfigured();

  openModal(
    'Confirm Email Invitation',
    `
      <div class="stack-md">
        <div class="callout info">
          <strong>Review before sending:</strong> Please confirm you want to send <strong>1 email</strong> with your class code via Gmail.
        </div>

        <div class="item-card stack-sm" style="background:#F8FAFC">
          <div><span class="field-hint">Action:</span> <strong>Send class invitation email via Gmail (1 email)</strong></div>
          <div><span class="field-hint">To:</span> <strong class="mono">${esc(info.cleanTo)}</strong></div>
          <div><span class="field-hint">Subject:</span> <strong>${esc(info.subject)}</strong></div>
          <div><span class="field-hint">Class Code Included:</span> <strong class="mono">${esc(info.classId)}</strong></div>
          <div>
            <div class="field-hint" style="margin-bottom:4px">Message Preview:</div>
            <pre style="margin:0;white-space:pre-wrap;font-family:inherit;font-size:.84rem;background:#FFFFFF;border:1px solid var(--border);border-radius:8px;padding:10px">${esc(info.bodyText)}</pre>
          </div>
        </div>

        <div id="confirm-inv-alert" class="callout danger ${apiReady ? 'hidden' : ''}" role="alert">
          ${apiReady ? '' : 'Direct in-app Gmail sending needs an OAuth Client ID configured by the site owner. You can send this exact email immediately with <strong>Open in Gmail</strong> or <strong>Open Email App</strong> below!'}
        </div>

        <div class="row-between">
          <button type="button" id="cinv-back" class="btn btn-secondary">← Cancel &amp; Edit</button>
          <div class="row">
            ${apiReady ? `
              <button type="button" id="cinv-send-api" class="gsi-material-button">${googleGIconSvg()}<span>Confirm &amp; Send via Gmail</span></button>
            ` : `
              <button type="button" id="cinv-open-gmail" class="btn btn-primary">✉️ Open in Gmail</button>
              <button type="button" id="cinv-open-mailto" class="btn btn-secondary">📧 Open Email App</button>
            `}
          </div>
        </div>
      </div>
    `,
    () => {
      document.getElementById('cinv-back').onclick = () => openInviteFriendsModal({ email: info.cleanTo, note: info.cleanNote });

      const launchExternalCompose = async (url, label) => {
        try {
          await recordInvitation(info.cleanTo, info.cleanNote, 'email_link');
        } catch (err) {
          handleFirestoreError(err, OperationType.CREATE, 'invitations');
          return;
        }
        window.open(url, '_blank', 'noopener,noreferrer');
        toast(`Opened ${label} with your class code for ${info.cleanTo}!`);
        openInviteFriendsModal();
      };

      const gmailWebBtn = document.getElementById('cinv-open-gmail');
      if (gmailWebBtn) gmailWebBtn.onclick = () => launchExternalCompose(info.gmailWebUrl, 'Gmail');

      const mailtoBtn = document.getElementById('cinv-open-mailto');
      if (mailtoBtn) mailtoBtn.onclick = () => launchExternalCompose(info.mailtoUrl, 'your email app');

      const apiSendBtn = document.getElementById('cinv-send-api');
      if (apiSendBtn) {
        apiSendBtn.onclick = async () => {
          const alertBox = document.getElementById('confirm-inv-alert');
          alertBox.classList.add('hidden');
          apiSendBtn.disabled = true;
          apiSendBtn.innerHTML = `${googleGIconSvg()}<span>Sending via Gmail...</span>`;
          try {
            await sendGmailInvite({ to: info.cleanTo, subject: info.subject, bodyText: info.bodyText });
            await recordInvitation(info.cleanTo, info.cleanNote, 'gmail_api');
            toast(`Invitation email sent to ${info.cleanTo}!`);
            openInviteFriendsModal();
          } catch (err) {
            alertBox.innerHTML = `${esc(err.message || 'Could not send via Gmail right now.')} <div class="row" style="margin-top:8px"><button type="button" id="cinv-fallback-web" class="btn btn-sm btn-secondary">Open in Gmail Web Instead</button></div>`;
            alertBox.classList.remove('hidden');
            const fbBtn = document.getElementById('cinv-fallback-web');
            if (fbBtn) fbBtn.onclick = () => launchExternalCompose(info.gmailWebUrl, 'Gmail');
          } finally {
            apiSendBtn.disabled = false;
            apiSendBtn.innerHTML = `${googleGIconSvg()}<span>Confirm &amp; Send via Gmail</span>`;
          }
        };
      }
    }
  );
}

function openInviteFriendsModal(prefill = { email: '', note: '' }) {
  if (!state.user || !state.profile?.classId) {
    toast('Join a class first to invite friends.', true);
    return;
  }

  const info = buildInviteContent('', '');
  openModal(
    `Invite Friends to ${info.className}`,
    `
      <div class="stack-md">
        <div class="invite-code-box">
          <div class="row-between">
            <div>
              <div class="field-hint">Special Class Code</div>
              <div class="mono" style="font-size:1.35rem;font-weight:800;color:var(--primary-dark);letter-spacing:.04em">${esc(info.classId)}</div>
            </div>
            <div class="row">
              <button type="button" id="inv-copy-code" class="btn btn-sm btn-secondary">📋 Copy Code</button>
              <button type="button" id="inv-copy-link" class="btn btn-sm btn-primary">🔗 Copy Join Link</button>
            </div>
          </div>
          <div class="field-hint" style="margin-top:6px;word-break:break-all">Direct Link: <span class="mono">${esc(info.inviteUrl)}</span></div>
        </div>

        <form id="invite-friend-form" class="stack-sm">
          <div class="field">
            <label for="inv-email">Friend's Email Address</label>
            <input id="inv-email" class="input" type="email" maxlength="254" value="${esc(prefill.email || '')}" placeholder="classmate@example.com" required>
          </div>
          <div class="field">
            <label for="inv-note">Personal Note (Optional)</label>
            <input id="inv-note" class="input" maxlength="240" value="${esc(prefill.note || '')}" placeholder="e.g., Join our study group for Friday's Math & Greek homework!">
          </div>
          <div id="inv-err" class="callout danger hidden" role="alert"></div>

          <div class="row" style="margin-top:4px">
            <button type="submit" id="inv-btn-gmail-api" class="gsi-material-button">
              ${googleGIconSvg()}
              <span>Send Email via Gmail</span>
            </button>
            <button type="button" id="inv-btn-gmail-web" class="btn btn-secondary">✉️ Open in Gmail</button>
            <button type="button" id="inv-btn-mailto" class="btn btn-ghost">📧 Email App</button>
          </div>
          <span class="field-hint">Your friend receives the class code <strong class="mono">${esc(info.classId)}</strong> and a direct join link. When they sign in and join, their invite automatically updates to <strong>Joined Class</strong>.</span>
        </form>

        <div class="stack-sm">
          <div class="row-between">
            <h3 class="section-title" style="font-size:.96rem">Sent Invitations (Only Visible to You)</h3>
            <span id="invite-sent-count" class="field-hint">${state.invitations.length} sent</span>
          </div>
          <div id="invite-sent-list" class="stack-sm"></div>
        </div>
      </div>
    `,
    () => {
      renderSentInvitesInModal();

      const validateInviteInputs = () => {
        const errBox = document.getElementById('inv-err');
        const email = document.getElementById('inv-email').value.trim().toLowerCase();
        const note = document.getElementById('inv-note').value.trim();
        errBox.classList.add('hidden');
        if (!EMAIL_RE.test(email)) {
          errBox.textContent = 'Please enter a valid email address for your friend.';
          errBox.classList.remove('hidden');
          document.getElementById('inv-email').focus();
          return null;
        }
        return { email, note };
      };

      document.getElementById('inv-copy-code').onclick = () => copyTextSafe(info.classId, `Copied class code ${info.classId}!`);
      document.getElementById('inv-copy-link').onclick = () => copyTextSafe(info.inviteUrl, 'Copied direct class invite link!');

      document.getElementById('invite-friend-form').onsubmit = (e) => {
        e.preventDefault();
        const vals = validateInviteInputs();
        if (!vals) return;
        openConfirmGmailSendModal(vals.email, vals.note);
      };

      const quickExternalSend = async (mode) => {
        const vals = validateInviteInputs();
        if (!vals) return;
        const payload = buildInviteContent(vals.email, vals.note);
        try {
          await recordInvitation(vals.email, vals.note, 'email_link');
        } catch (err) {
          handleFirestoreError(err, OperationType.CREATE, 'invitations');
          return;
        }
        const targetUrl = mode === 'gmail' ? payload.gmailWebUrl : payload.mailtoUrl;
        window.open(targetUrl, '_blank', 'noopener,noreferrer');
        document.getElementById('inv-email').value = '';
        document.getElementById('inv-note').value = '';
        toast(`Opened ${mode === 'gmail' ? 'Gmail' : 'your email app'} with your class invite for ${vals.email}!`);
      };

      document.getElementById('inv-btn-gmail-web').onclick = () => quickExternalSend('gmail');
      document.getElementById('inv-btn-mailto').onclick = () => quickExternalSend('mailto');
    }
  );
}

/* ================= SCHOOL BRANDING & CLASS ADMINS / PARTICIPANTS ================= */
function renderClassRolesInModal() {
  const container = document.getElementById('class-roles-list');
  if (!container) return;

  const isAdmin = isCurrentUserAdmin();
  const sorted = state.members.slice().sort((a, b) => {
    const rank = (m) => (isUidClassCreator(m.uid) ? 0 : isUidClassAdmin(m.uid) ? 1 : 2);
    return rank(a) - rank(b) || (a.displayName || '').localeCompare(b.displayName || '');
  });

  const adminCount = sorted.filter((m) => isUidClassAdmin(m.uid)).length;
  const participantCount = Math.max(0, sorted.length - adminCount);
  const summaryEl = document.getElementById('class-roles-summary');
  if (summaryEl) {
    summaryEl.innerHTML = `
      <span class="role-badge admin">🛡️ ${adminCount} Admin${adminCount === 1 ? '' : 's'}</span>
      <span class="role-badge participant">${participantCount} Participant${participantCount === 1 ? '' : 's'}</span>
    `;
  }

  if (!sorted.length) {
    container.innerHTML = '<div class="field-hint">No class members loaded yet.</div>';
    return;
  }

  container.innerHTML = sorted.map((m) => {
    const effStatus = getMemberEffectiveStatus(m);
    const dotCls = presenceDotClass(m);
    const creator = isUidClassCreator(m.uid);
    const memberAdmin = isUidClassAdmin(m.uid);
    const isMe = state.user && m.uid === state.user.uid;
    let actionHtml = '';
    if (isAdmin) {
      if (creator) {
        actionHtml = '<span class="field-hint">Class Creator</span>';
      } else if (memberAdmin) {
        actionHtml = `<button type="button" class="btn btn-sm btn-ghost" data-role-uid="${esc(m.uid)}" data-make-admin="false">Set as Participant</button>`;
      } else {
        actionHtml = `<button type="button" class="btn btn-sm btn-secondary" data-role-uid="${esc(m.uid)}" data-make-admin="true">🛡️ Make Admin</button>`;
      }
    }
    return `
      <div class="item-card row-between" style="padding:10px 12px">
        <div class="row" style="min-width:0">
          <div class="avatar-wrap">
            ${avatarHtml(m, 'sm')}
            <span class="presence-dot on-light${dotCls ? ' ' + dotCls : ''}" title="${esc(effStatus)}"></span>
          </div>
          <div style="min-width:0">
            <div class="row" style="gap:6px">
              <strong class="ellipsis">${esc(m.displayName)}${isMe ? ' (You)' : ''}</strong>
              ${roleBadgeHtml(m.uid)}
            </div>
            <div class="field-hint ellipsis">${esc(effStatus)}</div>
          </div>
        </div>
        <div>${actionHtml}</div>
      </div>
    `;
  }).join('');

  container.querySelectorAll('[data-role-uid]').forEach((btn) => {
    btn.onclick = async () => {
      const targetUid = btn.dataset.roleUid;
      const makeAdmin = btn.dataset.makeAdmin === 'true';
      const errBox = document.getElementById('cs-roles-error');
      if (errBox) errBox.classList.add('hidden');
      btn.disabled = true;
      btn.textContent = 'Updating...';
      try {
        await apiFetch(`/api/classes/${encodeURIComponent(state.profile.classId)}/admins`, {
          method: 'POST',
          body: JSON.stringify({ targetUid, makeAdmin })
        });
        toast(makeAdmin ? 'Promoted classmate to Class Admin!' : 'Updated member to Participant.');
      } catch (err) {
        if (errBox) {
          errBox.textContent = err.message || 'Could not update role.';
          errBox.classList.remove('hidden');
        }
        btn.disabled = false;
        btn.textContent = makeAdmin ? '🛡️ Make Admin' : 'Set as Participant';
      }
    };
  });
}

function openClassSettingsModal(initialTab = 'branding') {
  if (!state.user || !state.profile?.classId) {
    toast('Join or create a class first.', true);
    return;
  }

  const isAdmin = isCurrentUserAdmin();
  const classId = state.profile.classId;
  const className = state.classroom?.name || `Class ${classId}`;
  const schoolName = getClassSchoolName();
  let activeTab = initialTab;
  let pendingLogo = state.classroom?.schoolLogoUrl || '';

  openModal(
    isAdmin ? `School Branding & Admins · ${classId}` : `School Info & Class Roles · ${classId}`,
    `
      <div class="stack-md">
        <div class="tabs">
          <button type="button" class="tab-btn ${activeTab === 'branding' ? 'active' : ''}" data-cstab="branding">🏫 School Branding</button>
          <button type="button" class="tab-btn ${activeTab === 'roles' ? 'active' : ''}" data-cstab="roles">🛡️ Admins &amp; Participants</button>
        </div>

        <div id="cs-tab-branding" class="stack-sm ${activeTab !== 'branding' ? 'hidden' : ''}">
          ${isAdmin ? `
            <div class="callout info">
              As a <strong>Class Admin</strong>, you can customize your school name and upload a school logo. Changes update live for everyone in <strong class="mono">${esc(classId)}</strong>.
            </div>
            <form id="class-branding-form" class="stack-sm">
              <div class="field">
                <label>School Logo</label>
                <div class="avatar-picker-row">
                  <div id="cs-logo-preview" class="logo-preview-box">SC</div>
                  <div class="stack-sm" style="flex:1">
                    <div class="row">
                      <label for="cs-logo-file" class="btn btn-sm btn-secondary" style="cursor:pointer">🏫 Upload School Logo</label>
                      <input id="cs-logo-file" type="file" accept="image/*" class="sr-only">
                      <button type="button" id="cs-logo-clear" class="btn btn-sm btn-ghost">Remove Logo</button>
                    </div>
                    <span class="field-hint">PNG, JPG, or WebP school crest or emblem. Appears in the sidebar header and topbar for the whole class.</span>
                  </div>
                </div>
              </div>

              <div class="field">
                <label for="cs-school-name">School Name</label>
                <input id="cs-school-name" class="input" maxlength="80" value="${esc(schoolName)}" placeholder="e.g., Oakridge Middle School" required>
              </div>

              <div class="field">
                <label for="cs-class-name">Class Name</label>
                <input id="cs-class-name" class="input" maxlength="60" value="${esc(className)}" placeholder="e.g., Grade 7 Homeroom B" required>
              </div>

              <div id="cs-brand-error" class="callout danger hidden" role="alert"></div>
              <div class="row-between" style="margin-top:4px">
                <button type="button" id="cs-cancel" class="btn btn-secondary">Close</button>
                <button type="submit" id="cs-save-brand" class="btn btn-primary">💾 Save School Branding</button>
              </div>
            </form>
          ` : `
            <div class="item-card stack-sm" style="background:#F8FAFC">
              <div class="row" style="gap:14px">
                <div class="logo-preview-box">${pendingLogo ? `<img src="${esc(pendingLogo)}" alt="School logo">` : 'SC'}</div>
                <div>
                  <strong style="font-size:1.05rem;display:block">${esc(schoolName || 'StudyCircle School')}</strong>
                  <div class="field-hint">${esc(className)} · Code <span class="mono">${esc(classId)}</span></div>
                  <div style="margin-top:6px">${roleBadgeHtml(state.user.uid)}</div>
                </div>
              </div>
            </div>
            <div class="callout">
              You are a <strong>Participant</strong> in this class. Only designated <strong>Class Admins</strong> can customize the school name, upload a school logo, or promote other admins.
            </div>
          `}
        </div>

        <div id="cs-tab-roles" class="stack-sm ${activeTab !== 'roles' ? 'hidden' : ''}">
          <div class="row-between">
            <div class="field-hint">${isAdmin
              ? 'Designate classmates as <strong>Class Admins</strong> so they can also customize school branding and help manage the class.'
              : 'Class Admins can update school branding and designate other admins. Participants collaborate on calendars, chat, docs, and whiteboards.'}</div>
            <div id="class-roles-summary" class="row" style="gap:6px"></div>
          </div>
          <div id="cs-roles-error" class="callout danger hidden" role="alert"></div>
          <div id="class-roles-list" class="stack-sm"></div>
        </div>
      </div>
    `,
    () => {
      renderClassRolesInModal();

      document.querySelectorAll('[data-cstab]').forEach((btn) => {
        btn.onclick = () => {
          activeTab = btn.dataset.cstab;
          document.querySelectorAll('[data-cstab]').forEach((b) => b.classList.toggle('active', b.dataset.cstab === activeTab));
          document.getElementById('cs-tab-branding').classList.toggle('hidden', activeTab !== 'branding');
          document.getElementById('cs-tab-roles').classList.toggle('hidden', activeTab !== 'roles');
        };
      });

      if (isAdmin) {
        const syncLogo = () => {
          const el = document.getElementById('cs-logo-preview');
          if (!el) return;
          el.innerHTML = pendingLogo ? `<img src="${esc(pendingLogo)}" alt="School logo preview">` : 'SC';
        };
        syncLogo();

        document.getElementById('cs-logo-clear').onclick = () => { pendingLogo = ''; syncLogo(); };
        document.getElementById('cs-logo-file').onchange = async (e) => {
          const file = e.target.files?.[0];
          if (!file) return;
          try {
            pendingLogo = await resizeLogoFile(file);
            syncLogo();
            toast('School logo ready — click Save School Branding to apply!');
          } catch (err) {
            toast(err.message, true);
          }
        };
        document.getElementById('cs-cancel').onclick = closeModal;

        document.getElementById('class-branding-form').onsubmit = async (e) => {
          e.preventDefault();
          const errBox = document.getElementById('cs-brand-error');
          const saveBtn = document.getElementById('cs-save-brand');
          errBox.classList.add('hidden');

          const nextSchoolName = document.getElementById('cs-school-name').value.trim();
          const nextClassName = document.getElementById('cs-class-name').value.trim();
          saveBtn.disabled = true;
          saveBtn.textContent = 'Saving...';

          try {
            await apiFetch(`/api/classes/${encodeURIComponent(classId)}/branding`, {
              method: 'PATCH',
              body: JSON.stringify({
                schoolName: nextSchoolName,
                className: nextClassName,
                schoolLogoUrl: pendingLogo
              })
            });
            closeModal();
            toast('School branding updated for the entire class!');
          } catch (err) {
            errBox.textContent = err.message || 'Could not update school branding.';
            errBox.classList.remove('hidden');
          } finally {
            saveBtn.disabled = false;
            saveBtn.textContent = '💾 Save School Branding';
          }
        };
      }
    }
  );
}

function openOnlineModal() {
  const isAdmin = isCurrentUserAdmin();
  openModal(
    `Classmates in ${state.profile?.classId || 'Your Class'}`,
    `<div class="stack-sm">
      <div class="row-between">
        <div class="field-hint">Share class code <strong class="mono">${esc(state.profile?.classId || '')}</strong> so classmates can join!</div>
        <div class="row">
          <button type="button" id="online-roles-btn" class="btn btn-sm btn-secondary">${isAdmin ? '⚙️ Manage Admins' : '🛡️ View Roles'}</button>
          <button type="button" id="online-invite-btn" class="btn btn-sm btn-warm">✉️ Invite Friends</button>
        </div>
      </div>
      ${state.members.map((m) => {
        const effStatus = getMemberEffectiveStatus(m);
        const dotCls = presenceDotClass(m);
        const pillCls = effStatus === 'Online - Ready to Collaborate' ? 'done' : effStatus === 'Offline' ? 'upload' : 'api';
        return `
          <div class="item-card row-between">
            <div class="row">
              <div class="avatar-wrap">
                ${avatarHtml(m)}
                <span class="presence-dot on-light${dotCls ? ' ' + dotCls : ''}" title="${esc(effStatus)}"></span>
              </div>
              <div>
                <div class="row" style="gap:6px">
                  <strong>${esc(m.displayName)}</strong>
                  ${roleBadgeHtml(m.uid)}
                </div>
                <div class="field-hint">${esc(effStatus)}</div>
              </div>
            </div>
            <span class="source-pill ${pillCls}">${esc(effStatus === 'Online - Ready to Collaborate' ? 'Online' : effStatus)}</span>
          </div>
        `;
      }).join('')}
    </div>`,
    () => {
      const inviteBtn = document.getElementById('online-invite-btn');
      if (inviteBtn) inviteBtn.onclick = () => openInviteFriendsModal();
      const rolesBtn = document.getElementById('online-roles-btn');
      if (rolesBtn) rolesBtn.onclick = () => openClassSettingsModal('roles');
    }
  );
}

/* ================= AUTH LIFECYCLE & GLOBAL WIRING ================= */
let userProfileUnsub = null;

onAuthStateChanged(auth, async (user) => {
  if (userProfileUnsub) { userProfileUnsub(); userProfileUnsub = null; }
  clearSubscriptions();

  state.user = user;
  state.profile = null;
  state.classroom = null;
  state.members = [];
  state.assignments = [];
  state.messages = [];
  state.docs = [];
  state.boards = [];
  state.invitations = [];

  if (!user) {
    clearAccessToken();
    renderAll();
    return;
  }

  // Authenticated connectivity check per reference guidelines
  try {
    await getDocFromServer(doc(db, 'users', user.uid));
  } catch (err) {
    if (String(err?.message || '').includes('the client is offline')) {
      showAuthBanner('Unable to reach the classroom server right now. Check your connection and reload.');
    }
  }

  let currentClassId = null;
  userProfileUnsub = onSnapshot(
    doc(db, 'users', user.uid),
    (snap) => {
      state.profile = snap.exists() ? snap.data() : null;
      const nextClassId = state.profile?.classId || null;
      if (nextClassId !== currentClassId) {
        currentClassId = nextClassId;
        if (nextClassId) {
          attachClassSubscriptions(nextClassId);
        } else {
          clearSubscriptions();
        }
      }
      renderAll();
      if (!nextClassId) {
        openClassAndProfileModal('join');
      }
    },
    (err) => handleFirestoreError(err, OperationType.GET, `users/${user.uid}`)
  );
});

window.addEventListener('beforeunload', () => {
  if (state.user && state.profile?.classId) {
    touchPresence(false);
  }
});

document.querySelectorAll('.nav-btn[data-view], .mobile-nav-btn[data-view]').forEach((b) => {
  b.onclick = () => navigate(b.dataset.view);
});
document.getElementById('btn-menu-toggle').onclick = openDrawer;
document.getElementById('drawer-backdrop').onclick = closeDrawer;
document.getElementById('btn-sb-signin').onclick = ensureSignedIn;
document.getElementById('btn-top-signin').onclick = ensureSignedIn;
document.getElementById('btn-top-settings').onclick = () => openClassSettingsModal('branding');
document.getElementById('btn-sb-settings').onclick = () => { closeDrawer(); openClassSettingsModal('branding'); };
document.getElementById('btn-top-invite').onclick = () => openInviteFriendsModal();
document.getElementById('btn-sb-invite').onclick = () => { closeDrawer(); openInviteFriendsModal(); };
document.getElementById('btn-top-class').onclick = () => openClassAndProfileModal('join');
document.getElementById('btn-edit-profile').onclick = () => openClassAndProfileModal('profile');
document.getElementById('btn-top-upload').onclick = openUploadAssignmentModal;
document.getElementById('btn-top-api').onclick = openApiPullModal;
document.getElementById('btn-online-pill').onclick = openOnlineModal;
document.getElementById('sb-user-status').onchange = async (e) => {
  if (!state.user || !state.profile?.classId) return;
  const nextStatus = normalizeStatusText(e.target.value);
  try {
    await updateDoc(doc(db, 'users', state.user.uid), {
      statusText: nextStatus,
      isOnline: nextStatus !== 'Offline',
      lastSeen: Date.now(),
      updatedAt: Date.now()
    });
    toast(`Status updated to "${nextStatus}".`);
  } catch (err) {
    handleFirestoreError(err, OperationType.UPDATE, `users/${state.user.uid}`);
  }
};
document.getElementById('modal-close').onclick = closeModal;
document.getElementById('modal-backdrop').onclick = (e) => { if (e.target.id === 'modal-backdrop') closeModal(); };
document.getElementById('btn-signout').onclick = async () => {
  clearAccessToken();
  await touchPresence(false);
  await signOutUser();
  toast('Signed out.');
};
window.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    closeModal();
    closeDrawer();
  }
});

renderAll();
