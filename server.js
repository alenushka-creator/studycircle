import express from 'express';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { initializeApp, applicationDefault, getApps } from 'firebase-admin/app';
import { getAuth } from 'firebase-admin/auth';
import { getFirestore } from 'firebase-admin/firestore';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const configPath = path.join(__dirname, 'firebase-applet-config.json');
const firebaseConfig = JSON.parse(fs.readFileSync(configPath, 'utf8'));

if (!getApps().length) {
  initializeApp({
    credential: applicationDefault(),
    projectId: firebaseConfig.projectId
  });
}

const adminAuth = getAuth();
const adminDb = getFirestore(firebaseConfig.firestoreDatabaseId);

const VALID_SUBJECTS = ['Greek', 'Math', 'History', 'ELA', 'Science', 'Technology'];
const CLASS_CODE_RE = /^[A-Z0-9-]{4,20}$/;
const HEX_COLOR_RE = /^#[0-9a-fA-F]{6}$/;

const LMS_API_FEED = [
  {
    idSuffix: 'api-math-ratios',
    subject: 'Math',
    title: 'Fractions, Ratios & Real-World Scaling (Q1–Q4)',
    dueDate: '2026-12-30',
    sourceLabel: 'Synced via Google Classroom API',
    fileName: 'fractions_ratios_set.pdf',
    details: 'Solve scaling ratio, unit rate, and dividing fractions (3/4 ÷ 1/8) problems using bar models or ratio tables.'
  },
  {
    idSuffix: 'api-greek-school',
    subject: 'Greek',
    title: '«Μια μέρα στο σχολείο»: Articles (ο/η/το) & -ω Verbs',
    dueDate: '2026-12-31',
    sourceLabel: 'Synced via School LMS API',
    fileName: 'greek_articles_verbs.pdf',
    details: 'Match ο/η/το to school nouns (βιβλίο, τάξη, δάσκαλος, βιβλιοθήκη) and conjugate διαβάζω & γράφω.'
  },
  {
    idSuffix: 'api-ela-cer',
    subject: 'ELA',
    title: 'CER Paragraph: Character Choices in "The Science Fair Bet"',
    dueDate: '2027-01-02',
    sourceLabel: 'Synced via Google Classroom API',
    fileName: 'science_fair_bet_excerpt.docx',
    details: 'Write a Claim–Evidence–Reasoning paragraph with a 6–12 word embedded quote explaining why Leo restarts the volcano model.'
  },
  {
    idSuffix: 'api-sci-pond',
    subject: 'Science',
    title: 'Pond Ecosystem Food Web & 10% Energy Rule',
    dueDate: '2027-01-04',
    sourceLabel: 'Synced via Canvas LMS API',
    fileName: 'pond_food_web_lab.pdf',
    details: 'Organize Algae, Mayfly Larvae, Minnows, Bullfrogs, Blue Heron, and Decomposers with energy arrows and compute the 10% rule.'
  },
  {
    idSuffix: 'api-his-greece',
    subject: 'History',
    title: 'Athens vs. Sparta Primary Source Comparison',
    dueDate: '2027-01-05',
    sourceLabel: 'Synced via School LMS API',
    fileName: 'athens_sparta_sources.pdf',
    details: 'Compare governance, schooling, and daily life in Athens and Sparta citing Pericles and Xenophon.'
  },
  {
    idSuffix: 'api-tech-grid',
    subject: 'Technology',
    title: 'Responsive Webpage Layout & Debugging Lab',
    dueDate: '2027-01-06',
    sourceLabel: 'Synced via Google Classroom API',
    fileName: 'responsive_grid_lab.zip',
    details: 'Build a semantic 2-column webpage layout and trace an if/else quiz timer flowchart.'
  }
];

const app = express();
app.use(express.json({ limit: '512kb' }));

async function requireAuth(req, res, next) {
  const header = req.headers.authorization || '';
  const match = header.match(/^Bearer\s+(.+)$/i);
  if (!match) {
    return res.status(401).json({ error: 'Missing Authorization Bearer token.' });
  }
  try {
    req.user = await adminAuth.verifyIdToken(match[1]);
    return next();
  } catch (err) {
    console.error('verifyIdToken failed:', err?.message || err);
    return res.status(401).json({ error: 'Invalid or expired authentication token.' });
  }
}

function sanitizeAvatar(raw) {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (!trimmed) return '';
  if (trimmed.length > 120000) return '';
  if (trimmed.startsWith('data:image/jpeg;base64,') || trimmed.startsWith('data:image/png;base64,') || trimmed.startsWith('data:image/webp;base64,') || trimmed.startsWith('https://')) {
    return trimmed;
  }
  return '';
}

function sanitizeLogo(raw) {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (!trimmed) return '';
  if (trimmed.length > 180000) return '';
  if (trimmed.startsWith('data:image/jpeg;base64,') || trimmed.startsWith('data:image/png;base64,') || trimmed.startsWith('data:image/webp;base64,') || trimmed.startsWith('https://')) {
    return trimmed;
  }
  return '';
}

function getClassAdminIds(classData) {
  if (!classData) return [];
  const raw = Array.isArray(classData.adminIds) ? classData.adminIds : [];
  const set = new Set(raw.filter((id) => typeof id === 'string' && id.trim().length > 0));
  if (typeof classData.createdBy === 'string' && classData.createdBy.trim().length > 0) {
    set.add(classData.createdBy);
  }
  return Array.from(set);
}

async function seedStarterClassContent(classId, creatorUid, creatorName) {
  const now = Date.now();
  const batch = adminDb.batch();

  const starterAssignments = LMS_API_FEED.slice(0, 4);
  for (const item of starterAssignments) {
    const ref = adminDb.collection('assignments').doc(`${classId.toLowerCase()}-${item.idSuffix}`);
    batch.set(ref, {
      classId,
      ownerId: creatorUid,
      subject: item.subject,
      title: item.title,
      dueDate: item.dueDate,
      details: item.details,
      sourceType: 'api',
      sourceLabel: item.sourceLabel,
      fileName: item.fileName,
      fileSizeKb: 240,
      docId: '',
      createdAt: now
    }, { merge: true });
  }

  const starterDocs = [
    {
      id: `${classId.toLowerCase()}-doc-math`,
      subject: 'Math',
      title: 'Ratios & Dividing Fractions — Class Study Doc',
      content: '## Equivalent Ratios\n- Multiply or divide BOTH terms by the same number (3:2 × 4 = 12:8).\n\n## Dividing Fractions (3/4 ÷ 1/8)\n- Rewrite with a common denominator: **3/4 = 6/8**.\n- Six 1/8 pieces fit inside 6/8 → **6 brackets**.'
    },
    {
      id: `${classId.toLowerCase()}-doc-greek`,
      subject: 'Greek',
      title: 'Λεξιλόγιο «Στο Σχολείο» & Present Verbs',
      content: '## Definite Articles (ο / η / το)\n- **ο δάσκαλος** (teacher) · **η τάξη** (classroom) · **η βιβλιοθήκη** (library)\n- **το βιβλίο** (book) · **το τετράδιο** (notebook)\n\n## Present Tense (-ω verbs)\n- εγώ **-ω** · εσύ **-εις** · αυτός/ή/ό **-ει** · εμείς **-ουμε** · εσείς **-ετε** · αυτοί **-ουν**'
    },
    {
      id: `${classId.toLowerCase()}-doc-tech`,
      subject: 'Technology',
      title: 'Debugging Checklist & Logic Flow Notes',
      content: '## 3-Step Debugging Strategy\n- Check variable names and brackets `{ }`.\n- Trace step 1 and the last step of your loop.\n- Test small inputs before scaling up.'
    }
  ];

  for (const d of starterDocs) {
    batch.set(adminDb.collection('documents').doc(d.id), {
      classId,
      ownerId: creatorUid,
      subject: d.subject,
      title: d.title,
      content: d.content,
      updatedByUid: creatorUid,
      updatedByName: creatorName,
      updatedAt: now,
      history: [{ time: now, author: creatorName, note: 'Created starter class document' }]
    }, { merge: true });
  }

  batch.set(adminDb.collection('whiteboards').doc(`${classId.toLowerCase()}-wb-main`), {
    classId,
    ownerId: creatorUid,
    subject: 'Math',
    title: 'Class Shared Whiteboard',
    template: 'fractions',
    strokes: [],
    updatedByUid: creatorUid,
    updatedByName: creatorName,
    updatedAt: now
  }, { merge: true });

  batch.set(adminDb.collection('messages').doc(`${classId.toLowerCase()}-msg-welcome`), {
    classId,
    channel: 'All Class',
    ownerId: creatorUid,
    authorName: creatorName,
    authorColor: '#0D7377',
    authorAvatar: '',
    text: `Welcome to ${classId}! Upload assignments, sync from class APIs, edit shared docs, or sketch together on the whiteboard.`,
    createdAt: now
  }, { merge: true });

  await batch.commit();
}

// Health check
app.get('/api/health', (_req, res) => {
  res.json({ ok: true, service: 'studycircle' });
});

// Create a brand-new class with custom school name, optional school logo, and creator as Admin
app.post('/api/classes/create', requireAuth, async (req, res) => {
  try {
    const className = String(req.body?.className || '').trim().slice(0, 60);
    const schoolName = String(req.body?.schoolName || '').trim().slice(0, 80);
    const schoolLogoUrl = sanitizeLogo(req.body?.schoolLogoUrl || '');
    const rawCode = String(req.body?.classCode || '').trim().toUpperCase();
    const displayName = String(req.body?.displayName || req.user.name || 'Student').trim().slice(0, 40);
    const avatarColor = HEX_COLOR_RE.test(req.body?.avatarColor) ? req.body.avatarColor : '#0D7377';
    const avatarUrl = sanitizeAvatar(req.body?.avatarUrl || req.user.picture || '');
    const statusText = String(req.body?.statusText || 'Online - Ready to Collaborate').trim().slice(0, 80);

    if (schoolName.length < 2) {
      return res.status(400).json({ error: 'Please enter a school name (at least 2 characters).' });
    }
    if (className.length < 2) {
      return res.status(400).json({ error: 'Please enter a class name (at least 2 characters).' });
    }
    const suffix = Math.random().toString(36).slice(2, 6).toUpperCase();
    const classId = CLASS_CODE_RE.test(rawCode) ? rawCode : `CLS-${suffix}-2026`;

    const classRef = adminDb.collection('classes').doc(classId);
    const existing = await classRef.get();
    if (existing.exists) {
      return res.status(409).json({ error: `Class code ${classId} already exists. Join it or choose another code.` });
    }

    const now = Date.now();
    await classRef.set({
      classId,
      name: className,
      schoolName,
      schoolLogoUrl,
      adminIds: [req.user.uid],
      createdBy: req.user.uid,
      createdAt: now,
      updatedAt: now
    });

    await adminDb.collection('users').doc(req.user.uid).set({
      uid: req.user.uid,
      displayName,
      avatarUrl,
      avatarColor,
      statusText,
      classId,
      isOnline: statusText !== 'Offline',
      lastSeen: now,
      completedAssignmentIds: [],
      updatedAt: now
    }, { merge: true });

    await seedStarterClassContent(classId, req.user.uid, displayName);
    return res.status(201).json({ classId, name: className, schoolName, schoolLogoUrl, adminIds: [req.user.uid] });
  } catch (err) {
    console.error('POST /api/classes/create error:', err);
    return res.status(500).json({ error: 'Could not create class right now.' });
  }
});

// Join an existing class using its special class code (auto-initializes demo class OAK-7B-2026 on first visit)
app.post('/api/classes/join', requireAuth, async (req, res) => {
  try {
    const classId = String(req.body?.classCode || '').trim().toUpperCase();
    const displayName = String(req.body?.displayName || req.user.name || 'Student').trim().slice(0, 40);
    const avatarColor = HEX_COLOR_RE.test(req.body?.avatarColor) ? req.body.avatarColor : '#0D7377';
    const avatarUrl = sanitizeAvatar(req.body?.avatarUrl || req.user.picture || '');
    const statusText = String(req.body?.statusText || 'Online - Ready to Collaborate').trim().slice(0, 80);

    if (!CLASS_CODE_RE.test(classId)) {
      return res.status(400).json({ error: 'Class code must be 4–20 letters, numbers, or hyphens (e.g., OAK-7B-2026).' });
    }

    const classRef = adminDb.collection('classes').doc(classId);
    let classSnap = await classRef.get();
    const now = Date.now();

    if (!classSnap.exists && classId === 'OAK-7B-2026') {
      await classRef.set({
        classId,
        name: 'Class 7B',
        schoolName: 'Oakridge Middle School',
        schoolLogoUrl: '',
        adminIds: [req.user.uid],
        createdBy: req.user.uid,
        createdAt: now,
        updatedAt: now
      });
      await seedStarterClassContent(classId, req.user.uid, displayName);
      classSnap = await classRef.get();
    }

    if (!classSnap.exists) {
      return res.status(404).json({ error: `No class found for code "${classId}". Double-check the code or create a new class.` });
    }

    const userRef = adminDb.collection('users').doc(req.user.uid);
    const existingUser = await userRef.get();
    const prevCompleted = existingUser.exists && Array.isArray(existingUser.data()?.completedAssignmentIds)
      ? existingUser.data().completedAssignmentIds
      : [];

    await userRef.set({
      uid: req.user.uid,
      displayName,
      avatarUrl,
      avatarColor,
      statusText,
      classId,
      isOnline: statusText !== 'Offline',
      lastSeen: now,
      completedAssignmentIds: prevCompleted,
      updatedAt: now
    }, { merge: true });

    // Automatically mark matching pending friend invitations as accepted
    if (req.user.email && req.user.email_verified) {
      try {
        const normalizedEmail = String(req.user.email).trim().toLowerCase();
        const invSnap = await adminDb
          .collection('invitations')
          .where('inviteeEmail', '==', normalizedEmail)
          .get();
        const matching = invSnap.docs.filter((docSnap) => {
          const data = docSnap.data();
          return data.classId === classId && data.status === 'pending';
        });
        if (matching.length > 0) {
          const batch = adminDb.batch();
          matching.forEach((docSnap) => {
            batch.update(docSnap.ref, { status: 'accepted' });
          });
          await batch.commit();
        }
      } catch (invErr) {
        console.warn('Invitation acceptance update skipped:', invErr?.message || invErr);
      }
    }

    const classData = classSnap.data();
    return res.json({ classId, name: classData.name, schoolName: classData.schoolName || '' });
  } catch (err) {
    console.error('POST /api/classes/join error:', err);
    return res.status(500).json({ error: 'Could not join class right now.' });
  }
});

// Update class school branding (school name, class name, school logo) — Class Admins only
app.patch('/api/classes/:classId/branding', requireAuth, async (req, res) => {
  try {
    const classId = String(req.params.classId || '').trim().toUpperCase();
    if (!CLASS_CODE_RE.test(classId)) {
      return res.status(400).json({ error: 'Invalid class code.' });
    }

    const userSnap = await adminDb.collection('users').doc(req.user.uid).get();
    if (!userSnap.exists || userSnap.data()?.classId !== classId) {
      return res.status(403).json({ error: 'You must be a member of this class to update branding.' });
    }

    const classRef = adminDb.collection('classes').doc(classId);
    const classSnap = await classRef.get();
    if (!classSnap.exists) {
      return res.status(404).json({ error: 'Class not found.' });
    }

    const classData = classSnap.data();
    const adminIds = getClassAdminIds(classData);
    if (!adminIds.includes(req.user.uid)) {
      return res.status(403).json({ error: 'Only class admins can customize the school name and logo.' });
    }

    const schoolName = String(req.body?.schoolName ?? classData.schoolName ?? '').trim().slice(0, 80);
    const name = String(req.body?.className ?? classData.name ?? '').trim().slice(0, 60);
    if (schoolName.length < 2) {
      return res.status(400).json({ error: 'School name must be at least 2 characters.' });
    }
    if (name.length < 2) {
      return res.status(400).json({ error: 'Class name must be at least 2 characters.' });
    }

    let schoolLogoUrl = classData.schoolLogoUrl || '';
    if (Object.prototype.hasOwnProperty.call(req.body || {}, 'schoolLogoUrl')) {
      const rawLogo = req.body.schoolLogoUrl;
      if (rawLogo === '' || rawLogo === null) {
        schoolLogoUrl = '';
      } else {
        const cleaned = sanitizeLogo(rawLogo);
        if (!cleaned) {
          return res.status(400).json({ error: 'Please upload a valid PNG, JPG, or WebP logo image (under 180 KB).' });
        }
        schoolLogoUrl = cleaned;
      }
    }

    const updatedAt = Date.now();
    await classRef.update({
      name,
      schoolName,
      schoolLogoUrl,
      adminIds,
      updatedAt
    });

    return res.json({ classId, name, schoolName, schoolLogoUrl, updatedAt });
  } catch (err) {
    console.error('PATCH /api/classes/:classId/branding error:', err);
    return res.status(500).json({ error: 'Could not save school branding right now.' });
  }
});

// Designate or remove a Class Admin (promote Participant -> Admin, or demote Admin -> Participant)
app.post('/api/classes/:classId/admins', requireAuth, async (req, res) => {
  try {
    const classId = String(req.params.classId || '').trim().toUpperCase();
    if (!CLASS_CODE_RE.test(classId)) {
      return res.status(400).json({ error: 'Invalid class code.' });
    }

    const callerSnap = await adminDb.collection('users').doc(req.user.uid).get();
    if (!callerSnap.exists || callerSnap.data()?.classId !== classId) {
      return res.status(403).json({ error: 'You must be a member of this class to manage admins.' });
    }

    const classRef = adminDb.collection('classes').doc(classId);
    const classSnap = await classRef.get();
    if (!classSnap.exists) {
      return res.status(404).json({ error: 'Class not found.' });
    }

    const classData = classSnap.data();
    const currentAdmins = getClassAdminIds(classData);
    if (!currentAdmins.includes(req.user.uid)) {
      return res.status(403).json({ error: 'Only class admins can manage class admin roles.' });
    }

    const targetUid = String(req.body?.targetUid || '').trim();
    const makeAdmin = Boolean(req.body?.makeAdmin);
    if (!targetUid || targetUid.length > 128) {
      return res.status(400).json({ error: 'Please specify a valid class member.' });
    }

    const targetSnap = await adminDb.collection('users').doc(targetUid).get();
    if (!targetSnap.exists || targetSnap.data()?.classId !== classId) {
      return res.status(404).json({ error: 'That user is not a member of this class.' });
    }

    const nextSet = new Set(currentAdmins);
    if (makeAdmin) {
      if (nextSet.size >= 25 && !nextSet.has(targetUid)) {
        return res.status(400).json({ error: 'Maximum of 25 class admins reached.' });
      }
      nextSet.add(targetUid);
    } else {
      if (targetUid === classData.createdBy) {
        return res.status(400).json({ error: 'The class creator remains a Class Admin.' });
      }
      nextSet.delete(targetUid);
      if (nextSet.size === 0) {
        return res.status(400).json({ error: 'Every class must have at least one Class Admin.' });
      }
    }

    const adminIds = Array.from(nextSet);
    await classRef.update({ adminIds, updatedAt: Date.now() });
    return res.json({ classId, adminIds });
  } catch (err) {
    console.error('POST /api/classes/:classId/admins error:', err);
    return res.status(500).json({ error: 'Could not update class role right now.' });
  }
});

// Pull assignments via classroom API connector (supports custom JSON feed URL or built-in LMS sync)
app.post('/api/classes/:classId/pull-assignments', requireAuth, async (req, res) => {
  try {
    const classId = String(req.params.classId || '').trim().toUpperCase();
    if (!CLASS_CODE_RE.test(classId)) {
      return res.status(400).json({ error: 'Invalid class code.' });
    }

    const userSnap = await adminDb.collection('users').doc(req.user.uid).get();
    if (!userSnap.exists || userSnap.data()?.classId !== classId) {
      return res.status(403).json({ error: 'You must be a member of this class to sync assignments.' });
    }

    const provider = String(req.body?.provider || 'Google Classroom API').trim().slice(0, 60);
    const customFeedUrl = String(req.body?.feedUrl || '').trim();
    const now = Date.now();
    let imported = [];

    if (customFeedUrl) {
      let parsedUrl;
      try {
        parsedUrl = new URL(customFeedUrl);
      } catch {
        return res.status(400).json({ error: 'Feed URL must be a valid https:// URL.' });
      }
      if (parsedUrl.protocol !== 'https:') {
        return res.status(400).json({ error: 'Only https:// classroom JSON feeds are supported.' });
      }
      const response = await fetch(parsedUrl.toString(), { signal: AbortSignal.timeout(6000) });
      if (!response.ok) {
        return res.status(502).json({ error: `Feed returned HTTP ${response.status}.` });
      }
      const payload = await response.json();
      const list = Array.isArray(payload) ? payload : Array.isArray(payload?.assignments) ? payload.assignments : [];
      imported = list.slice(0, 10).map((item, idx) => ({
        id: `${classId.toLowerCase()}-ext-${now}-${idx}`,
        subject: VALID_SUBJECTS.includes(item.subject) ? item.subject : 'Technology',
        title: String(item.title || 'Synced Assignment').trim().slice(0, 120),
        dueDate: /^\d{4}-\d{2}-\d{2}$/.test(String(item.dueDate || '')) ? String(item.dueDate) : '2027-01-05',
        details: String(item.details || item.description || 'Pulled from external classroom JSON API.').trim().slice(0, 1200),
        sourceLabel: `Synced via ${provider}`,
        fileName: String(item.fileName || 'api_feed_item.json').slice(0, 120)
      }));
    } else {
      const existingSnap = await adminDb.collection('assignments').where('classId', '==', classId).get();
      const existingTitles = new Set(existingSnap.docs.map(d => d.data().title));
      imported = LMS_API_FEED
        .filter(item => !existingTitles.has(item.title))
        .map(item => ({
          id: `${classId.toLowerCase()}-${item.idSuffix}`,
          subject: item.subject,
          title: item.title,
          dueDate: item.dueDate,
          details: item.details,
          sourceLabel: `Synced via ${provider}`,
          fileName: item.fileName
        }));
    }

    if (imported.length === 0) {
      return res.json({ syncedCount: 0, message: 'All assignments from this API feed are already on your class calendar.' });
    }

    const batch = adminDb.batch();
    for (const item of imported) {
      batch.set(adminDb.collection('assignments').doc(item.id), {
        classId,
        ownerId: req.user.uid,
        subject: item.subject,
        title: item.title,
        dueDate: item.dueDate,
        details: item.details,
        sourceType: 'api',
        sourceLabel: item.sourceLabel,
        fileName: item.fileName,
        fileSizeKb: 0,
        docId: '',
        createdAt: now
      }, { merge: true });
    }
    await batch.commit();

    return res.json({ syncedCount: imported.length, message: `Synced ${imported.length} assignment(s) via ${provider}.` });
  } catch (err) {
    console.error('POST /api/classes/:classId/pull-assignments error:', err);
    return res.status(500).json({ error: 'Failed to sync assignments from API.' });
  }
});

// Serve built Vite static frontend
const distDir = path.join(__dirname, 'dist');
app.use(express.static(distDir));
app.get('*', (_req, res) => {
  res.sendFile(path.join(distDir, 'index.html'));
});

const port = Number(process.env.PORT || 8080);
const host = process.env.K_SERVICE ? '0.0.0.0' : '127.0.0.1';
app.listen(port, host, () => {
  console.log(`StudyCircle listening on http://localhost:${port}`);
});
