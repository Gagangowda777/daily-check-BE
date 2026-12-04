import crypto from 'node:crypto'
import express from 'express'
import { ROLE_LABELS, todayIso } from './defaults.js'

const TOKEN_TTL_MS = 8 * 60 * 60 * 1000 // one school shift
const ROLES = Object.keys(ROLE_LABELS)
const SECTION_ROLES = ['teacher', 'leader']

const httpError = (status, message) => Object.assign(new Error(message), { status })

// An env secret keeps tokens valid across restarts. The dev fallback keeps
// `npm run dev` working out of the box, but production must set AUTH_SECRET.
const secret = () => process.env.AUTH_SECRET || 'daily-check-dev-only-secret'

const sign = (payload) =>
  crypto.createHmac('sha256', secret()).update(payload).digest('base64url')

export function issueToken(user) {
  const payload = Buffer.from(
    JSON.stringify({ ...user, exp: Date.now() + TOKEN_TTL_MS })
  ).toString('base64url')
  return `${payload}.${sign(payload)}`
}

export function verifyToken(token) {
  if (!token || !token.includes('.')) return null
  const [payload, signature] = token.split('.')
  if (!payload || !signature) return null

  const expected = sign(payload)
  const given = Buffer.from(signature)
  const wanted = Buffer.from(expected)
  if (given.length !== wanted.length) return null
  if (!crypto.timingSafeEqual(given, wanted)) return null

  let data
  try {
    data = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'))
  } catch {
    return null
  }

  if (!data?.exp || data.exp < Date.now()) return null
  if (!ROLES.includes(data.role)) return null
  return data
}

async function sectionSummary(Student) {
  const groups = await Student.aggregate([
    { $group: { _id: { grade: '$grade', section: '$section' }, count: { $sum: 1 } } },
    { $sort: { '_id.section': 1 } },
  ])

  const grades = { PU1: [], PU2: [] }
  let total = 0
  for (const group of groups) {
    grades[group._id.grade]?.push({ section: group._id.section, count: group.count })
    total += group.count
  }
  return { grades, total, today: todayIso() }
}

export function buildAuthRouter({ Student, Section }) {
  const router = express.Router()

  // Public: the sign-in screen needs the section list before it has a token.
  router.get('/sections', async (req, res, next) => {
    try {
      res.json(await sectionSummary(Student))
    } catch (error) {
      next(error)
    }
  })

  router.post('/login', async (req, res, next) => {
    try {
      const { role, email, password, grade, section } = req.body || {}

      if (!ROLES.includes(role)) throw httpError(400, 'Choose a valid sign-in type.')
      if (!String(email || '').trim()) throw httpError(400, 'Enter your email address.')
      if (!password) throw httpError(400, 'Enter your password.')

      const demoPassword = process.env.DEMO_PASSWORD || 'demo1234'
      if (String(password) !== demoPassword) {
        throw httpError(401, 'Incorrect email or password.')
      }

      const user = {
        role,
        label: ROLE_LABELS[role],
        email: String(email).trim(),
        grade: null,
        section: null,
        sectionLabel: null,
        name: null,
      }

      // Shared desks have no class; show the role's own name on their dashboard.
      if (role === 'transport' || role === 'disciplinary') user.name = ROLE_LABELS[role]

      if (SECTION_ROLES.includes(role)) {
        const wantedGrade = grade === 'PU2' ? 'PU2' : grade === 'PU1' ? 'PU1' : null
        const wantedSection = String(section || '').trim().toUpperCase()
        if (!wantedGrade || !/^[A-Z]{1,2}$/.test(wantedSection)) {
          throw httpError(400, 'Pick the section you are assigned to.')
        }

        if (role === 'teacher') {
          const doc = await Section.findOne({
            grade: wantedGrade,
            section: wantedSection,
          }).lean()
          if (!doc) throw httpError(404, 'That section has no class teacher on record.')
          user.name = doc.teacher
        } else {
          const leader = await Student.findOne({
            grade: wantedGrade,
            section: wantedSection,
          })
            .sort({ rollNo: 1 })
            .lean()
          if (!leader) throw httpError(404, 'That section is not on the roster.')
          user.name = leader.name
        }

        user.grade = wantedGrade
        user.section = wantedSection
        user.sectionLabel = `${wantedGrade === 'PU1' ? '11' : '12'}${wantedSection}`
      }

      res.json({ token: issueToken(user), user })
    } catch (error) {
      next(error)
    }
  })

  return router
}

export function requireAuth(req, res, next) {
  const header = req.headers.authorization || ''
  const token = header.startsWith('Bearer ') ? header.slice(7).trim() : ''
  const user = verifyToken(token)
  if (!user) {
    res.status(401).json({ error: 'Your session is missing or has expired. Sign in again.' })
    return
  }
  req.user = user
  next()
}

// Role boundaries. Admins see everything; every other role is confined to the
// screens it actually uses.
export function authorize(req, res, next) {
  const role = req.user?.role
  if (role === 'admin') {
    next()
    return
  }

  const path = req.path
  // Every dashboard shares one inbox endpoint; the server decides which rows
  // the signed-in role may see.
  if (path === '/messages/inbox' || path.startsWith('/messages/inbox/')) {
    next()
    return
  }

  // The announcement screens on every dashboard share one photo board.
  const announcement = path === '/announcements' || path.startsWith('/announcements/')

  // Broadcast archives are read by every dashboard, inside its inbox.
  // The class leader also posts their own proof photo against an archived day.
  const archives = path === '/archives' || path.startsWith('/archives/')

  // The daily broadcast photo and screenshot are read by every dashboard that
  // shows broadcasts; only the class leader uploads them.
  const broadcastProof = path === '/broadcast/proofs' || path === '/leader/broadcast-proof'

  // The super admin inbox shows the admin desk's read tracking for every
  // broadcast and announcement, so it reads the same sources and sheet.
  const superAdminTracking =
    role === 'superadmin' && (path === '/admin/tracking' || path === '/messages/sent')

  // Super admin manages the same routes as the transport desk. Only the
  // route-management reads and writes are opened here.
  // The extra class report is the same screen on the admin and super admin
  // desks.
  const reportRead = path === '/reports/extra-class'

  const superAdminTransport =
    role === 'superadmin' &&
    (path === '/transport/routes' ||
      path === '/transport/today' ||
      /^\/transport\/routes\/[^/]+$/.test(path) ||
      /^\/transport\/routes\/[^/]+\/students$/.test(path) ||
      /^\/transport\/students\/[^/]+$/.test(path) ||
      /^\/transport\/routes\/[^/]+\/students\/[^/]+$/.test(path))

  // The disciplinary desk only runs the after-school extra class.
  const disciplinaryDesk =
    role === 'disciplinary' && path.startsWith('/disciplinary/')

  // The teacher and class leader inboxes have the same broadcast and
  // announcement read tracking as the admin desk.
  const teacherTracking =
    role === 'teacher' && (path === '/admin/tracking' || path === '/messages/sent')
  const leaderTracking =
    role === 'leader' && (path === '/admin/tracking' || path === '/messages/sent')

  // Transport sees announcement read tracking only; broadcasts stay off that
  // inbox.
  const transportAnnouncementTracking =
    role === 'transport' &&
    path === '/admin/tracking' &&
    req.query.kind === 'announcement'

  const allowed =
    (role === 'superadmin' &&
      (path.startsWith('/superadmin/') ||
        announcement ||
        archives ||
        broadcastProof ||
        superAdminTracking ||
        superAdminTransport ||
        reportRead)) ||
    (role === 'teacher' &&
      (path.startsWith('/teacher/') ||
        announcement ||
        archives ||
        broadcastProof ||
        teacherTracking)) ||
    (role === 'transport' &&
      (path.startsWith('/transport/') ||
        announcement ||
        archives ||
        broadcastProof ||
        transportAnnouncementTracking)) ||
    // The class leader posts the announcement photos and the daily broadcast
    // proof every dashboard reads.
    (role === 'leader' &&
      (path.startsWith('/leader/') ||
        path === '/inbox' ||
        announcement ||
        archives ||
        broadcastProof ||
        leaderTracking)) ||
    (role === 'disciplinary' && disciplinaryDesk) ||
    (role === 'gate' &&
      (path.startsWith('/gate/') ||
        announcement ||
        archives ||
        broadcastProof ||
        path === '/students/search' ||
        /^\/students\/[A-Za-z0-9_-]+$/.test(path)))

  if (!allowed) {
    res.status(403).json({ error: 'Your role does not have access to that.' })
    return
  }
  next()
}

// Teachers and leaders can only ever act on their own section, regardless of
// what the browser sends. A class teacher reads any class: the GET query keeps
// the requested section while every change stays on their own.
export function scopeToUser(req, res, next) {
  const { role, grade, section } = req.user || {}
  if (role === 'teacher' || role === 'leader') {
    const path = `${req.baseUrl || ''}${req.path || req.url || ''}`
    const readsAnyClass =
      req.method === 'GET' && role === 'teacher' && path.includes('/teacher/')
    if (req.query && typeof req.query === 'object' && !readsAnyClass) {
      req.query.grade = grade
      req.query.section = section
    }
    if (req.body && typeof req.body === 'object' && !Array.isArray(req.body)) {
      req.body.grade = grade
      req.body.section = section
    }
  }
  next()
}
