import express from 'express'
import { randomUUID } from 'node:crypto'
import { ensureDay } from './day.js'
import { uploadAudio, uploadImage } from './cloudinary.js'
import { inboxFileUrl, saveInboxFile } from './fileStore.js'
import ClassUpload from './models/ClassUpload.js'
import DayArchive from './models/DayArchive.js'
import {
  DEFAULT_BUS_CUTOFF,
  DEFAULT_ENTRY_SUBJECTS,
  DEFAULT_EXIT_REASONS,
  isSchoolDay,
  todayIso,
} from './defaults.js'

const SECOND_CUTOFF = DEFAULT_BUS_CUTOFF
// The coordinator enters every section's data for the day before this clock.
const ENTRY_CUTOFF = '10:30'
const ACK_WINDOW_MINUTES = 30
const EXIT_STATUSES = ['pending', 'acknowledged', 'absent', 'excused', 'resolved']
const ACTIVE_WINDOW_DAYS = 30

const DEFAULT_SETTINGS = {
  exitReasons: [...DEFAULT_EXIT_REASONS],
  entrySubjects: [...DEFAULT_ENTRY_SUBJECTS],
  busCutoff: DEFAULT_BUS_CUTOFF,
  routeCutoffs: {},
  routeSchedules: {},
}

const HANDOVER_OUTCOMES = {
  cleared: { label: 'Cleared & Sent to Class', status: 'resolved' },
  'sent-home': { label: 'Sent Home', status: 'excused' },
  'parent-called': { label: 'Parent Called', status: 'acknowledged' },
}

async function loadSettings(Settings) {
  const doc = await Settings.findOne({ key: 'main' }).lean()
  if (!doc) return { ...DEFAULT_SETTINGS }

  const cutoffs = doc.routeCutoffs
  const schedules = doc.routeSchedules
  return {
    exitReasons: doc.exitReasons?.length ? doc.exitReasons : DEFAULT_SETTINGS.exitReasons,
    entrySubjects: doc.entrySubjects?.length ? doc.entrySubjects : DEFAULT_SETTINGS.entrySubjects,
    busCutoff: doc.busCutoff || DEFAULT_SETTINGS.busCutoff,
    routeCutoffs:
      cutoffs instanceof Map ? Object.fromEntries(cutoffs) : cutoffs || {},
    routeSchedules:
      schedules instanceof Map ? Object.fromEntries(schedules) : schedules || {},
  }
}

async function writeAudit(AuditLog, action, detail) {
  await AuditLog.create({ at: new Date(), action, detail })
}

const MESSAGE_TYPES = {
  update: 'Update',
  announcement: 'Announcement',
  'authorized-exit': 'Authorized Exit',
  broadcast: 'Broadcast',
}

// Names used on the admin desk. Older leader rows carry no fromRole, so a row
// whose sender is not one of these desks is treated as the class teacher's.
const ADMIN_SENDERS = new Set(['Admin / Coordinator', 'Super Admin'])

const INBOX_ROLE_LABEL = {
  admin: 'Admin / Coordinator',
  superadmin: 'Super Admin',
  teacher: 'Class Teacher',
  leader: 'Class Leader',
  transport: 'Transport In-Charge',
  gate: 'Gate / Security',
}

const INBOX_TARGETS = {
  teacher: ['LEADER', 'ADMIN', 'ALL'],
  leader: ['TEACHER', 'ADMIN', 'ALL'],
  transport: ['ADMIN', 'ALL'],
  gate: ['ADMIN', 'ALL'],
  admin: ['SUPERADMIN', 'TEACHER', 'LEADER', 'TRANSPORT', 'GATE', 'ALL'],
  superadmin: ['ADMIN', 'TEACHER', 'LEADER', 'ALL'],
}

const classLabelOf = (grade, section) => `${grade === 'PU1' ? '11' : '12'}${section}`
const isNcReason = (reason = '') => {
  const withoutNegatedNc = String(reason || '').replace(/\bnon[-\s]?ncs?\b/gi, '')
  return /(?:\bncs?\b|non[-\s]?compliance)/i.test(withoutNegatedNc)
}

const escapeRegex = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

const isoDaysAgo = (days) =>
  new Date(Date.now() - days * 24 * 60 * 60 * 1000).toLocaleDateString('en-CA')

// The school day before an ISO date, used to spot a student who is on the same
// restriction sheet two days running.
const previousIso = (iso) => {
  const when = new Date(`${iso}T00:00:00Z`)
  if (Number.isNaN(when.getTime())) return ''
  when.setUTCDate(when.getUTCDate() - 1)
  return when.toISOString().slice(0, 10)
}

const toMinutes = (clock) => {
  if (!clock) return null
  const [hours, minutes] = clock.split(':').map(Number)
  return hours * 60 + minutes
}

// The school clock is Indian Standard Time no matter where the API runs, so
// every timestamp the dashboards show matches the wall clock in the office.
const IST = 'Asia/Kolkata'

const istParts = (value = new Date()) => {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: IST,
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(value)
  const part = (type) => parts.find((entry) => entry.type === type)?.value || '00'
  return { hour: part('hour'), minute: part('minute'), second: part('second') }
}

const istClock = (value) => {
  const { hour, minute } = istParts(value)
  return `${hour}:${minute}`
}

const istClockSeconds = (value) => {
  const { hour, minute, second } = istParts(value)
  return `${hour}:${minute}:${second}`
}

const clockNow = () => {
  const { hour, minute } = istParts()
  return Number(hour) * 60 + Number(minute)
}

// R1, R2, … R27 instead of the lexicographic R1, R10, R11, R2.
const routeNumber = (route) => {
  const match = String(route || '').match(/(\d+)/)
  return match ? Number(match[1]) : Number.MAX_SAFE_INTEGER
}

const byRoute = (a, b) =>
  routeNumber(a) - routeNumber(b) || String(a).localeCompare(String(b))

// Express 4 does not await handlers, so unwrap rejections into JSON errors.
const api = (handler) => (req, res, next) => handler(req, res).catch(next)

const httpError = (status, message) => Object.assign(new Error(message), { status })

async function allSections({ Student }) {
  const groups = await Student.aggregate([
    { $group: { _id: { grade: '$grade', section: '$section' } } },
    { $sort: { '_id.section': 1 } },
  ])
  return groups.map((group) => ({ grade: group._id.grade, section: group._id.section }))
}

function scope(query, fallbackDate) {
  const filter = { date: query.date || fallbackDate }
  if (query.grade && query.grade !== 'ALL') filter.grade = query.grade
  if (query.section && query.section !== 'ALL') filter.section = query.section
  return filter
}

const countByStatus = (groups) =>
  Object.fromEntries(EXIT_STATUSES.map((status) => [
    status,
    groups.find((group) => group._id === status)?.count || 0,
  ]))

// Documents accepted in the inbox. The extension decides the type, then the
// uploaded bytes must carry the matching signature for binary formats.
const DOCUMENT_TYPES = {
  pdf: { mimes: ['application/pdf'], label: 'PDF document' },
  doc: { mimes: ['application/msword'], label: 'Word document' },
  docx: {
    mimes: ['application/vnd.openxmlformats-officedocument.wordprocessingml.document'],
    label: 'Word document',
  },
  xls: { mimes: ['application/vnd.ms-excel'], label: 'Excel sheet' },
  xlsx: {
    mimes: ['application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'],
    label: 'Excel sheet',
  },
  ppt: { mimes: ['application/vnd.ms-powerpoint'], label: 'PowerPoint' },
  pptx: {
    mimes: ['application/vnd.openxmlformats-officedocument.presentationml.presentation'],
    label: 'PowerPoint',
  },
  txt: { mimes: ['text/plain'], label: 'Text file' },
  csv: { mimes: ['text/csv', 'application/csv'], label: 'CSV file' },
}

const OLE_SIGNATURE = Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1])

const startsWith = (buffer, prefix) =>
  buffer.length >= prefix.length && buffer.subarray(0, prefix.length).equals(prefix)

const documentLooksValid = (extension, bytes) => {
  if (extension === 'pdf') return startsWith(bytes, Buffer.from('%PDF-'))
  if (['docx', 'xlsx', 'pptx'].includes(extension)) {
    return startsWith(bytes, Buffer.from([0x50, 0x4b, 0x03, 0x04]))
  }
  if (['doc', 'xls', 'ppt'].includes(extension)) return startsWith(bytes, OLE_SIGNATURE)
  if (['txt', 'csv'].includes(extension)) return !bytes.subarray(0, 4096).includes(0)
  return false
}

export function buildRecordsRouter({
  Student,
  DailyRecord,
  BusLog,
  EntrySection,
  LeaderMessage,
  LeaderNote,
  TeacherNotice,
  InboxMessage,
  Section,
  Settings,
  AuditLog,
  GateLog,
  DailyNote,
  SectionNc,
  Announcement,
}) {
  const router = express.Router()

  // Any screen that reads today can safely ask for the day to exist first.
  // Memory-cached, so it is a no-op after the first call.
  const ensureToday = () => ensureDay({ Student, DailyRecord, BusLog })

  // ---- announcement photos ------------------------------------------------

  // One viewer per dashboard account, so "seen" is per person rather than
  // shared between everyone signed in as the same role.
  const viewerKey = (user) => (user ? `${user.role}:${user.email || user.name || ''}` : '')

  const announcementOut = (doc, viewer = '') => ({
    id: String(doc._id),
    kind: doc.kind || 'announcement',
    title: doc.title || '',
    caption: doc.caption || '',
    photoUrl: doc.photoUrl || null,
    author: doc.authorName,
    authorRole: doc.authorRole,
    context: doc.context || null,
    seen: viewer ? (doc.viewedBy || []).includes(viewer) : false,
    date: doc.createdAt
      ? new Date(doc.createdAt).toLocaleDateString('en-CA', { timeZone: IST })
      : '',
    atIst: doc.createdAt ? istClock(doc.createdAt) : '',
    createdAt: doc.createdAt,
  })

  // The broadcast board is the same board of posts as the announcement
  // screen; rows written before the board had its own kind stay announcements.
  router.get(
    '/announcements',
    api(async (req, res) => {
      const kind = req.query.kind === 'broadcast' ? 'broadcast' : 'announcement'
      const filter = kind === 'broadcast' ? { kind } : { kind: { $ne: 'broadcast' } }
      const docs = await Announcement.find(filter)
        .sort({ createdAt: -1 })
        .limit(60)
        .lean()
      const viewer = viewerKey(req.user)
      res.json({ kind, announcements: docs.map((doc) => announcementOut(doc, viewer)) })
    })
  )

  // An announcement is read only when that particular row is opened, the same
  // way an inbox message is.
  router.post(
    '/announcements/:id/view',
    api(async (req, res) => {
      const viewer = viewerKey(req.user)
      if (!/^[0-9a-f]{24}$/i.test(req.params.id)) throw httpError(400, 'Unknown announcement.')

      const doc = await Announcement.findById(req.params.id)
      if (!doc) throw httpError(404, 'That announcement is no longer available.')

      doc.viewedBy = [...new Set([...(doc.viewedBy || []), viewer].filter(Boolean))]
      // A class is tracked once, by the first person from it who opens the
      // photo, with the moment that happened.
      const label =
        req.user?.grade && req.user?.section
          ? classLabelOf(req.user.grade, req.user.section)
          : null
      if (label && !(doc.classViews || []).some((row) => row.label === label)) {
        doc.classViews.push({ label, at: new Date() })
      }
      await doc.save()
      res.json({ ok: true, seen: true })
    })
  )

  // The camera sends a resized JPEG as a data URL; the API uploads it to
  // Cloudinary and keeps only the address, so the photo never sits in Mongo.
  router.post(
    '/announcements',
    api(async (req, res) => {
      const role = req.user?.role
      // A broadcast is the same board post as an announcement: the admin desk
      // writes the title and the description, and every class leader proves it
      // afterwards with a screenshot. Only the admin desk posts broadcasts.
      const kind = req.body?.kind === 'broadcast' ? 'broadcast' : 'announcement'
      const producers =
        kind === 'broadcast' ? ['admin', 'superadmin'] : ['leader', 'admin', 'superadmin']
      if (!producers.includes(role)) {
        throw httpError(
          403,
          kind === 'broadcast'
            ? 'Only the admin desk posts broadcasts.'
            : 'Only the admin desk or the class leader posts announcements.'
        )
      }

      // The admin desk writes the title and description only; the class leader
      // fills the photo in afterwards. A class leader's own post is still the
      // photo announcement it always was.
      const { image, caption = '', title = '', description = '' } = req.body || {}
      const heading = String(title || '').trim()
      const text = String(role === 'leader' ? caption : description).trim()
      if (text.length > 1000) throw httpError(400, 'Keep the description under 1000 characters.')
      if (heading.length > 140) throw httpError(400, 'Keep the title under 140 characters.')
      if (role !== 'leader' && !heading) {
        throw httpError(
          400,
          `Give the ${kind === 'broadcast' ? 'broadcast' : 'announcement'} a title.`
        )
      }

      let upload = null
      if (image && kind === 'announcement') {
        const match = String(image).match(
          /^data:image\/(png|jpe?g|webp);base64,([A-Za-z0-9+/=]+)$/
        )
        if (!match) throw httpError(400, 'Choose a JPG, PNG or WEBP image to post.')

        const bytes = Buffer.from(match[2], 'base64')
        if (bytes.length > 6 * 1024 * 1024) {
          throw httpError(413, 'That photo is too large. Take it again.')
        }

        const mime =
          match[1] === 'png' ? 'image/png' : match[1] === 'webp' ? 'image/webp' : 'image/jpeg'
        upload = await uploadImage(bytes, {
          folder: 'daily-check/announcements',
          mime,
        })
      }
      if (!upload && role === 'leader') throw httpError(400, 'Take or choose a photo to post.')

      const doc = await Announcement.create({
        kind,
        title: heading,
        caption: text,
        photoUrl: upload?.url || null,
        photoPublicId: upload?.publicId || null,
        authorRole: role,
        authorName: req.user?.name || INBOX_ROLE_LABEL[role] || role,
        authorEmail: req.user?.email || null,
        context: req.user?.grade
          ? `${classLabelOf(req.user.grade, req.user.section)} · ${INBOX_ROLE_LABEL[role]}`
          : null,
        viewedBy: [viewerKey(req.user)].filter(Boolean),
      })

      // The admin desk's announcement is also delivered to every class leader
      // as an inbox message, so it shows up in their chats unread. Reading it
      // there marks this announcement seen for that class. A leader's own
      // photo post is not sent back to the leaders.
      if (role !== 'leader') {
        const classes = await Student.aggregate([
          { $group: { _id: { grade: '$grade', section: '$section' } } },
        ])
        if (classes.length) {
          await LeaderMessage.insertMany(
            classes.map((cls) => ({
              date: istDateOf(doc.createdAt),
              grade: cls._id.grade,
              section: cls._id.section,
              title: heading || (kind === 'broadcast' ? 'Broadcast' : 'Announcement'),
              body:
                text ||
                (kind === 'broadcast'
                  ? 'A new broadcast is on the board. Open it to add the class screenshot.'
                  : 'A new announcement is on the board. Open it to add the class picture.'),
              type: kind,
              target: 'Whole School',
              sender: INBOX_ROLE_LABEL[role] || 'Admin / Coordinator',
              fromRole: 'admin',
              sentBy: req.user?.email || null,
              announcementId: doc._id,
              sentAt: istClock(doc.createdAt),
            })),
            { ordered: false }
          )
        }
      }

      await writeAudit(
        AuditLog,
        kind === 'broadcast'
          ? 'Broadcast posted'
          : upload
            ? 'Announcement photo posted'
            : 'Announcement posted',
        `${INBOX_ROLE_LABEL[role] || role}: ${heading || upload?.url || kind}`
      )
      res.status(201).json({ announcement: announcementOut(doc.toObject(), viewerKey(req.user)) })
    })
  )

  // ---- announcement and broadcast tracking ------------------------------
  // One sheet for the admin desk: every class on the roster, whether it opened
  // the chosen post, when it did, and the proof that class uploaded (a class
  // picture for an announcement, a screenshot for a broadcast).
  const IST_OFFSET = '+05:30'
  const istDateOf = (value) =>
    value ? new Date(value).toLocaleDateString('en-CA', { timeZone: IST }) : ''
  const clockOnly = (value) => {
    if (!value) return null
    const [hours, minutes] = String(value).split(':')
    return `${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}`
  }

  router.get(
    '/admin/tracking',
    api(async (req, res) => {
      const kind = req.query.kind === 'announcement' ? 'announcement' : 'broadcast'
      const wantedId = String(req.query.id || '').trim()
      if (!wantedId) throw httpError(400, 'Pick a post to track.')

      const noun = kind === 'broadcast' ? 'broadcast' : 'announcement'
      if (!/^[0-9a-f]{24}$/i.test(wantedId)) throw httpError(400, `Pick a ${noun} to track.`)

      const doc = await Announcement.findOne({ _id: wantedId, kind }).lean()
      if (!doc) throw httpError(404, `That ${noun} is no longer on the board.`)

      const title = doc.title || doc.caption || (kind === 'broadcast' ? 'Broadcast' : 'Announcement')
      const date = istDateOf(doc.createdAt)
      const sentAt = istClock(doc.createdAt)
      const target = 'Whole School'
      const id = String(doc._id)

      // Which class opened the post, and the moment it did.
      const views = new Map() // "11A" -> { date, time, by }
      const uploadsByClass = new Map() // "11A" -> { url, at, by }
      // The class leader's own photo announcement carries its picture; it is
      // proof for that announcement only. A broadcast is proved by the
      // screenshots each class uploaded against it below.
      let ownPhoto = null

      // The proof a class uploaded for this exact post: a class picture for
      // an announcement, a screenshot for a broadcast.
      const uploads = await ClassUpload.find({
        messageId: doc._id,
        kind: kind === 'broadcast' ? 'screenshot' : 'picture',
      }).lean()
      for (const upload of uploads) {
        uploadsByClass.set(upload.label, {
          url: upload.photoUrl,
          urls: (upload.photos?.length
            ? upload.photos.map((photo) => photo.url)
            : [upload.photoUrl]
          ).filter(Boolean),
          at: upload.uploadedAt ? istClock(upload.uploadedAt) : null,
          by: upload.uploadedBy || null,
          byEmail: upload.uploadedByEmail || null,
          note: upload.note || '',
        })
      }

      if (kind === 'announcement') {
        const contextLabel = String(doc.context || '').split('·')[0].trim()
        if (doc.photoUrl && /^1[12][A-Z]{1,2}$/.test(contextLabel)) {
          ownPhoto = {
            label: contextLabel,
            url: doc.photoUrl,
            urls: [doc.photoUrl],
            at: istClock(doc.createdAt),
            by: null,
            note: '',
          }
        }
      }

      for (const view of doc.classViews || []) {
        if (!view?.label) continue
        views.set(String(view.label), {
          date: view.at ? istDateOf(view.at) : null,
          time: view.at ? istClock(view.at) : null,
          by: null,
        })
      }

      // The class leader on record is the first student by roll number, the
      // same rule the leader sign-in uses.
      const grouped = await Student.aggregate([
        { $sort: { rollNo: 1 } },
        {
          $group: {
            _id: { grade: '$grade', section: '$section' },
            leader: { $first: '$name' },
          },
        },
        { $sort: { '_id.grade': 1, '_id.section': 1 } },
      ])

      const rows = grouped.map((row, index) => {
        const label = classLabelOf(row._id.grade, row._id.section)
        const view = views.get(label) || null
        // A post's proof is only the file uploaded against that post.
        const photo =
          uploadsByClass.get(label) ||
          (kind === 'announcement' && ownPhoto?.label === label ? ownPhoto : null) ||
          null
        return {
          sno: index + 1,
          label,
          grade: row._id.grade,
          section: row._id.section,
          leader: row.leader || '',
          status: view ? 'viewed' : 'pending',
          viewedDate: view?.date || null,
          viewedTime: view?.time || null,
          viewedBy: view?.by || null,
          photoUrl: photo?.url || null,
          photoUrls: photo?.urls || (photo?.url ? [photo.url] : []),
          photoAt: photo?.at || null,
          photoBy: photo?.by || null,
          photoByEmail: photo?.byEmail || null,
          photoNote: photo?.note || null,
        }
      })

      // A class leader only ever reads their own class's row; the admin desk,
      // the super admin and the class teacher read the whole sheet.
      const scoped =
        req.user?.role === 'leader' && req.user.grade
          ? rows.filter(
              (row) => row.grade === req.user.grade && row.section === req.user.section
            )
          : rows
      const view = scoped.map((row, index) => ({ ...row, sno: index + 1 }))

      res.json({
        kind,
        id,
        title,
        date,
        sentAt,
        target,
        summary: {
          total: view.length,
          viewed: view.filter((row) => row.status === 'viewed').length,
          pending: view.filter((row) => row.status === 'pending').length,
          notSent: view.filter((row) => row.status === 'not-sent').length,
          photos: view.filter((row) => row.photoUrl).length,
        },
        rows: view,
      })
    })
  )

  router.get(
    '/filters',
    api(async (req, res) => {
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

      res.json({ grades, total, today: todayIso() })
    })
  )

  // The four live KPI cards: buses, exit, entry and class-leader messages.
  router.get(
    '/kpi',
    api(async (req, res) => {
      await ensureToday()
      const match = scope(req.query, todayIso())
      const date = match.date
      const isToday = date === todayIso()
      // Past days are complete, so every clock window has already elapsed.
      const clock = isToday ? clockNow() : 24 * 60
      const settings = await loadSettings(Settings)

      const sectionFilter = {}
      if (match.grade) sectionFilter.grade = match.grade
      if (match.section) sectionFilter.section = match.section

      const exitMatch = { ...match, restrictionType: 'exit' }
      const entryMatch = { ...match, restrictionType: 'entry' }

      const [busRoutes, entrySections, messages, exitRows, entryRows, handover, exitGroups, entryGroups, busLateGroups, routeRiderGroups] =
        await Promise.all([
          BusLog.find({ date }).sort({ route: 1 }).lean(),
          EntrySection.find({ date, ...sectionFilter }).sort({ grade: 1, section: 1 }).lean(),
          LeaderMessage.find({ date, ...sectionFilter }).sort({ sentAt: -1 }).lean(),
          DailyRecord.find(exitMatch)
            .sort({ section: 1, rollNo: 1 })
            .limit(120)
            .select('-_id rollNo name grade section restrictionReason resolutionStatus')
            .lean(),
          DailyRecord.find(entryMatch)
            .sort({ section: 1, rollNo: 1 })
            .limit(120)
            .select('-_id rollNo name grade section restrictionReason resolutionStatus handover')
            .lean(),
          DailyRecord.countDocuments({ ...entryMatch, handover: true }),
          DailyRecord.aggregate([{ $match: exitMatch }, { $group: { _id: '$resolutionStatus', count: { $sum: 1 } } }]),
          DailyRecord.aggregate([{ $match: entryMatch }, { $group: { _id: '$resolutionStatus', count: { $sum: 1 } } }]),
          DailyRecord.aggregate([
            { $match: { date, busLate: true } },
            { $group: { _id: '$busRoute', count: { $sum: 1 } } },
          ]),
          DailyRecord.aggregate([
            {
              $match: {
                date,
                ...sectionFilter,
                busRoute: { $ne: null },
                rider: { $ne: false },
              },
            },
            { $group: { _id: '$busRoute', count: { $sum: 1 } } },
          ]),
        ])

      // Route codes are strings, so sort numerically (R1, R2, … R10).
      busRoutes.sort((a, b) => Number(a.route.slice(1)) - Number(b.route.slice(1)))

      // A manual transport override wins over the computed lateness, and the
      // affected count comes from the students actually marked late: the
      // stored BusLog.late/affectedStudents are only the last computed values.
      const busLateMap = new Map(busLateGroups.map((group) => [group._id, group.count]))
      const routeRiderMap = new Map(routeRiderGroups.map((group) => [group._id, group.count]))
      // Late status follows the route's live cut-off (or a transport override),
      // so the KPI card cannot drift from the transport screen.
      const effectiveLate = (route) => {
        if (route.overrideLate === true || route.overrideLate === false) return route.overrideLate
        const arrival = toMinutes(route.arrivalTime)
        const cutoffMin = toMinutes(settings.routeCutoffs?.[route.route] || settings.busCutoff)
        return arrival !== null && arrival > cutoffMin
      }
      const hasOverride = (route) => route.overrideLate === true || route.overrideLate === false

      const lateRoutes = busRoutes.filter(effectiveLate)
      const notArrived = busRoutes.filter((route) => !route.arrivalTime && !hasOverride(route))
      const busCutoffPassed = clock >= toMinutes(SECOND_CUTOFF)

      const exitByStatus = countByStatus(exitGroups)
      const exitTotal = EXIT_STATUSES.reduce((sum, status) => sum + exitByStatus[status], 0)

      const entryByStatus = countByStatus(entryGroups)
      const entryTotal = EXIT_STATUSES.reduce((sum, status) => sum + entryByStatus[status], 0)

      const entryCutoffPassed = clock >= toMinutes(ENTRY_CUTOFF)
      const incompleteSections = entrySections.filter(
        (section) => !section.submittedAt || toMinutes(section.submittedAt) > toMinutes(ENTRY_CUTOFF)
      )

      const messageItems = messages.map((message) => {
        const sent = toMinutes(message.sentAt)
        // A class leader marks a message read by opening the inbox; older rows
        // still carry an explicit acknowledgement stamp.
        const readAt = message.seenAt || message.acknowledgedAt || null
        const readName = message.seenBy || message.acknowledgedBy || null
        const readMinutes = toMinutes(readAt)
        const slowRead = readMinutes !== null && readMinutes - sent > ACK_WINDOW_MINUTES
        const overdue =
          clock - sent > ACK_WINDOW_MINUTES && (readMinutes === null || slowRead)
        return {
          grade: message.grade,
          section: message.section,
          title: message.title,
          sentAt: message.sentAt,
          sentAtIst: istClock(message.createdAt),
          readAt,
          readBy: readName,
          overdue,
        }
      })

      res.json({
        date,
        buses: {
          totalRoutes: busRoutes.length,
          lateRoutes: lateRoutes.length,
          affectedStudents: lateRoutes.reduce(
            (sum, route) => sum + (routeRiderMap.get(route.route) || 0),
            0
          ),
          cutoff: settings.busCutoff,
          notArrived: notArrived.map((route) => ({
            route: route.route,
            affectedStudents: busLateMap.get(route.route) || 0,
          })),
          secondCutoff: SECOND_CUTOFF,
          cutoffPassed: busCutoffPassed,
          alert: busCutoffPassed && notArrived.length > 0,
          routes: busRoutes.map((route) => ({
            route: route.route,
            arrivalTime: route.arrivalTime,
            late: effectiveLate(route),
            affectedStudents: busLateMap.get(route.route) || 0,
          })),
        },
        exit: {
          total: exitTotal,
          active: exitTotal - exitByStatus.resolved,
          ...exitByStatus,
          students: exitRows,
        },
        entry: {
          total: entryTotal,
          ...entryByStatus,
          handoverQueue: handover,
          cutoff: ENTRY_CUTOFF,
          cutoffPassed: entryCutoffPassed,
          sectionsIncomplete: entryCutoffPassed ? incompleteSections.length : 0,
          incompleteSections: entryCutoffPassed
            ? incompleteSections.map((section) => ({
                grade: section.grade,
                section: section.section,
                submittedAt: section.submittedAt,
              }))
            : [],
          students: entryRows,
        },
        messages: {
          sent: messageItems.length,
          overdue: messageItems.filter((message) => message.overdue).length,
          overdueSections: [
            ...new Set(
              messageItems
                .filter((message) => message.overdue)
                .map((message) => `${message.grade === 'PU1' ? '11' : '12'}${message.section}`)
            ),
          ],
          windowMinutes: ACK_WINDOW_MINUTES,
          items: messageItems,
        },
      })
    })
  )

  // ---- quick actions -----------------------------------------------------

  router.post(
    '/restrictions/exit',
    api(async (req, res) => {
      const { rollNo, reason, endDate = null, untilResolved = false, date } = req.body || {}

      if (!rollNo) throw httpError(400, 'Pick a student from the master list.')
      const settings = await loadSettings(Settings)
      if (!settings.exitReasons.includes(reason)) {
        throw httpError(400, 'Choose a reason from the list.')
      }
      if (!untilResolved && !endDate) {
        throw httpError(400, 'Set an end date or choose Until Resolved.')
      }

      const day = date || todayIso()
      const student = await Student.findOne({ rollNo }).lean()
      if (!student) throw httpError(404, 'That student is not in the master list.')

      const record = await DailyRecord.findOneAndUpdate(
        { date: day, rollNo: student.rollNo },
        {
          $set: {
            restrictionType: 'exit',
            restrictionReason: reason,
            resolutionStatus: 'pending',
            restrictionEndDate: untilResolved ? null : endDate,
            restrictionUntilResolved: Boolean(untilResolved),
            pendingSubjects: [],
            handover: false,
            resolvedOn: null,
          },
          $setOnInsert: {
            date: day,
            student: student._id,
            rollNo: student.rollNo,
            name: student.name,
            grade: student.grade,
            section: student.section,
            attendance: 'present',
            busRoute: student.busRoute,
            busLate: false,
          },
        },
        { upsert: true, new: true }
      ).lean()

      await writeAudit(
        AuditLog,
        'Exit restriction added',
        `${student.rollNo}: ${reason}${untilResolved ? ' (until resolved)' : ` until ${endDate}`}`
      )
      res.status(201).json({ date: day, student, record })
    })
  )

  router.post(
    '/restrictions/entry',
    api(async (req, res) => {
      const { rollNo, subjects = [], date } = req.body || {}

      if (!rollNo) throw httpError(400, 'Pick a student from the master list.')
      const picked = [...new Set(subjects)]
      if (picked.length === 0) throw httpError(400, 'Select at least one pending subject.')
      const settings = await loadSettings(Settings)
      const unknown = picked.filter((subject) => !settings.entrySubjects.includes(subject))
      if (unknown.length) throw httpError(400, `Unknown subject: ${unknown.join(', ')}`)

      const day = date || todayIso()
      const student = await Student.findOne({ rollNo }).lean()
      if (!student) throw httpError(404, 'That student is not in the master list.')

      const record = await DailyRecord.findOneAndUpdate(
        { date: day, rollNo: student.rollNo },
        {
          $set: {
            restrictionType: 'entry',
            restrictionReason: picked.join(', '),
            pendingSubjects: picked,
            resolutionStatus: 'pending',
            restrictionEndDate: null,
            restrictionUntilResolved: false,
            handover: false,
            resolvedOn: null,
          },
          $setOnInsert: {
            date: day,
            student: student._id,
            rollNo: student.rollNo,
            name: student.name,
            grade: student.grade,
            section: student.section,
            attendance: 'present',
            busRoute: student.busRoute,
            busLate: false,
          },
        },
        { upsert: true, new: true }
      ).lean()

      await writeAudit(
        AuditLog,
        'Entry restriction added',
        `${student.rollNo}: ${picked.join(', ')}`
      )
      res.status(201).json({ date: day, student, record })
    })
  )

  router.post(
    '/restrictions/exit/bulk',
    api(async (req, res) => {
      const { rows = [], date } = req.body || {}
      if (!Array.isArray(rows) || rows.length === 0) {
        throw httpError(400, 'Provide a list of exit restriction rows to import.')
      }

      const day = date || todayIso()
      const settings = await loadSettings(Settings)
      const defaultReason = settings.exitReasons[0] || 'Crossed 3 NCs'

      const rollMap = new Map()
      for (const row of rows) {
        if (!row.rollNo) continue
        const norm = String(row.rollNo).trim().toUpperCase()
        rollMap.set(norm, row)
      }

      const rollNos = Array.from(rollMap.keys())
      const students = await Student.find({ rollNo: { $in: rollNos } }).lean()
      const studentMap = new Map(students.map((s) => [s.rollNo, s]))

      const ops = []
      const errors = []
      let successCount = 0

      for (const [normRoll, row] of rollMap.entries()) {
        const student = studentMap.get(normRoll)
        if (!student) {
          errors.push({ rollNo: normRoll, error: 'Student not found on master roster' })
          continue
        }

        const reason = row.reason && String(row.reason).trim() ? String(row.reason).trim() : defaultReason
        // An explicit "today only" row must stay that way; give it today's date
        // so the register never holds a restriction with no expiry.
        const untilResolved = row.untilResolved === false
          ? false
          : Boolean(row.untilResolved || !row.endDate)
        const endDate = untilResolved ? null : row.endDate || day

        ops.push({
          updateOne: {
            filter: { date: day, rollNo: student.rollNo },
            update: {
              $set: {
                restrictionType: 'exit',
                restrictionReason: reason,
                resolutionStatus: 'pending',
                restrictionEndDate: endDate,
                restrictionUntilResolved: untilResolved,
                pendingSubjects: [],
                handover: false,
                resolvedOn: null,
              },
              $setOnInsert: {
                date: day,
                student: student._id,
                rollNo: student.rollNo,
                name: student.name,
                grade: student.grade,
                section: student.section,
                attendance: 'present',
                busRoute: student.busRoute,
                busLate: false,
              },
            },
            upsert: true,
          },
        })
        successCount += 1
      }

      if (ops.length > 0) {
        await DailyRecord.bulkWrite(ops, { ordered: false })
        await writeAudit(
          AuditLog,
          'Bulk exit restrictions feed',
          `${successCount} student(s) updated for ${day}${errors.length ? `, ${errors.length} failed` : ''}`
        )
      }

      res.json({ ok: true, count: successCount, total: rows.length, errors })
    })
  )

  router.post(
    '/restrictions/entry/bulk',
    api(async (req, res) => {
      const { rows = [], date } = req.body || {}
      if (!Array.isArray(rows) || rows.length === 0) {
        throw httpError(400, 'Provide a list of entry restriction rows to import.')
      }

      const day = date || todayIso()

      const rollMap = new Map()
      for (const row of rows) {
        if (!row.rollNo) continue
        const norm = String(row.rollNo).trim().toUpperCase()
        rollMap.set(norm, row)
      }

      const rollNos = Array.from(rollMap.keys())
      const students = await Student.find({ rollNo: { $in: rollNos } }).lean()
      const studentMap = new Map(students.map((s) => [s.rollNo, s]))

      const ops = []
      const errors = []
      let successCount = 0

      for (const [normRoll, row] of rollMap.entries()) {
        const student = studentMap.get(normRoll)
        if (!student) {
          errors.push({ rollNo: normRoll, error: 'Student not found on master roster' })
          continue
        }

        let subjects = []
        if (Array.isArray(row.subjects)) {
          subjects = row.subjects.map((s) => String(s).trim()).filter(Boolean)
        } else if (typeof row.subjects === 'string' && row.subjects.trim()) {
          subjects = row.subjects.split(/[,;/+]+/).map((s) => s.trim()).filter(Boolean)
        }

        if (subjects.length === 0) {
          subjects = ['All Subjects']
        }

        const reason = subjects.join(', ')

        ops.push({
          updateOne: {
            filter: { date: day, rollNo: student.rollNo },
            update: {
              $set: {
                restrictionType: 'entry',
                restrictionReason: reason,
                pendingSubjects: subjects,
                resolutionStatus: 'pending',
                restrictionEndDate: null,
                restrictionUntilResolved: false,
                handover: false,
                resolvedOn: null,
              },
              $setOnInsert: {
                date: day,
                student: student._id,
                rollNo: student.rollNo,
                name: student.name,
                grade: student.grade,
                section: student.section,
                attendance: 'present',
                busRoute: student.busRoute,
                busLate: false,
              },
            },
            upsert: true,
          },
        })
        successCount += 1
      }

      if (ops.length > 0) {
        await DailyRecord.bulkWrite(ops, { ordered: false })
        await writeAudit(
          AuditLog,
          'Bulk entry restrictions feed',
          `${successCount} student(s) updated for ${day}${errors.length ? `, ${errors.length} failed` : ''}`
        )
      }

      res.json({ ok: true, count: successCount, total: rows.length, errors })
    })
  )

  // The roster screen lists students with a search, class filter and paging.
  router.get(
    '/students',
    api(async (req, res) => {
      const search = String(req.query.q || '').trim()
      const grade = req.query.grade && req.query.grade !== 'ALL' ? String(req.query.grade) : ''
      const section =
        req.query.section && req.query.section !== 'ALL'
          ? String(req.query.section).trim().toUpperCase()
          : ''
      const limit = Math.min(200, Math.max(1, Number(req.query.limit) || 40))
      const offset = Math.max(0, Number(req.query.offset) || 0)

      const filter = {}
      if (grade) filter.grade = grade === 'PU2' ? 'PU2' : 'PU1'
      if (section) filter.section = section
      if (search) {
        const rx = new RegExp(escapeRegex(search), 'i')
        filter.$or = [{ rollNo: rx }, { name: rx }]
      }

      const [rows, total, byGrade, bySection] = await Promise.all([
        Student.find(filter)
          .sort({ grade: 1, section: 1, rollNo: 1 })
          .skip(offset)
          .limit(limit)
          .select('rollNo name grade section busRoute')
          .lean(),
        Student.countDocuments(filter),
        Student.aggregate([{ $group: { _id: '$grade', count: { $sum: 1 } } }]),
        Student.aggregate([
          { $group: { _id: { grade: '$grade', section: '$section' } } },
          { $count: 'sections' },
        ]),
      ])

      res.json({
        rows,
        total,
        offset,
        limit,
        counts: Object.fromEntries(byGrade.map((row) => [row._id, row.count])),
        sections: bySection[0]?.sections || 0,
      })
    })
  )

  router.post(
    '/students',
    api(async (req, res) => {
      const { rollNo, name, grade, section, busRoute = null } = req.body || {}
      if (!rollNo || !name || !grade || !section) {
        throw httpError(400, 'Roll number, name, grade (PU1/PU2), and section are required.')
      }
      const normRoll = String(rollNo).trim().toUpperCase()
      const normGrade = grade === 'PU2' ? 'PU2' : 'PU1'
      const normSection = String(section).trim().toUpperCase()

      const exists = await Student.findOne({ rollNo: normRoll }).lean()
      if (exists) {
        throw httpError(400, `Student with roll number "${normRoll}" already exists.`)
      }

      const student = await Student.create({
        rollNo: normRoll,
        name: String(name).trim(),
        grade: normGrade,
        section: normSection,
        busRoute: busRoute ? String(busRoute).trim().toUpperCase() : null,
      })

      const day = todayIso()
      await DailyRecord.updateOne(
        { date: day, rollNo: normRoll },
        {
          $setOnInsert: {
            date: day,
            student: student._id,
            rollNo: student.rollNo,
            name: student.name,
            grade: student.grade,
            section: student.section,
            attendance: 'present',
            busRoute: student.busRoute,
            busLate: false,
            rider: true,
          },
        },
        { upsert: true }
      )

      await writeAudit(AuditLog, 'Student created', `${normRoll}: ${student.name} (${normGrade}/${normSection})`)
      res.status(201).json({ ok: true, student })
    })
  )

  router.post(
    '/students/bulk',
    api(async (req, res) => {
      const { rows = [] } = req.body || {}
      if (!Array.isArray(rows) || rows.length === 0) {
        throw httpError(400, 'Provide a list of student rows to import.')
      }

      const day = todayIso()
      const studentOps = []
      const accepted = []
      const errors = []

      for (const row of rows) {
        const rollNo = row.rollNo ? String(row.rollNo).trim().toUpperCase() : ''
        const name = row.name ? String(row.name).trim() : ''
        let grade = row.grade ? String(row.grade).trim().toUpperCase() : ''
        let section = row.section ? String(row.section).trim().toUpperCase() : ''
        const busRoute = row.busRoute ? String(row.busRoute).trim().toUpperCase() : null

        if (!rollNo || !name) {
          errors.push({ rollNo: rollNo || 'N/A', error: 'Roll number and name are required.' })
          continue
        }

        if (!grade) {
          if (section.startsWith('11')) {
            grade = 'PU1'
            section = section.slice(2)
          } else if (section.startsWith('12')) {
            grade = 'PU2'
            section = section.slice(2)
          } else if (rollNo.startsWith('25') || rollNo.startsWith('24')) {
            grade = 'PU2'
          } else {
            grade = 'PU1'
          }
        }

        if (!section) section = 'A'

        studentOps.push({
          updateOne: {
            filter: { rollNo },
            update: {
              $set: {
                name,
                grade,
                section,
                busRoute,
              },
            },
            upsert: true,
          },
        })

        accepted.push({ rollNo, name, grade, section, busRoute })
      }

      const successCount = accepted.length

      if (studentOps.length > 0) {
        await Student.bulkWrite(studentOps, { ordered: false })

        // Today's rows carry the student id: the (date, student) unique index
        // rejects a second row with an empty id for the same day.
        const ids = new Map(
          (
            await Student.find({ rollNo: { $in: accepted.map((row) => row.rollNo) } })
              .select('rollNo')
              .lean()
          ).map((student) => [student.rollNo, student._id])
        )
        const dailyOps = accepted.map((row) => ({
          updateOne: {
            filter: { date: day, rollNo: row.rollNo },
            update: {
              $set: {
                name: row.name,
                grade: row.grade,
                section: row.section,
                busRoute: row.busRoute,
              },
              $setOnInsert: {
                date: day,
                student: ids.get(row.rollNo),
                rollNo: row.rollNo,
                attendance: 'present',
                busLate: false,
                rider: true,
              },
            },
            upsert: true,
          },
        }))
        if (dailyOps.length > 0) {
          await DailyRecord.bulkWrite(dailyOps, { ordered: false })
        }
        // A route in this upload must appear on the transport log the same day.
        await syncRouteLogs(
          day,
          rows.map((row) => (row.busRoute ? String(row.busRoute).trim().toUpperCase() : null))
        )
        await writeAudit(AuditLog, 'Bulk roster import', `${successCount} students imported/updated from Excel/sheet`)
      }

      res.json({ ok: true, count: successCount, total: rows.length, errors })
    })
  )

  router.put(
    '/students/:rollNo',
    api(async (req, res) => {
      const rollNo = String(req.params.rollNo).trim().toUpperCase()
      const { name, grade, section, busRoute } = req.body || {}

      const student = await Student.findOne({ rollNo })
      if (!student) throw httpError(404, `Student with roll number "${rollNo}" not found.`)

      if (name) student.name = String(name).trim()
      if (grade) student.grade = grade === 'PU2' ? 'PU2' : 'PU1'
      if (section) student.section = String(section).trim().toUpperCase()
      if (busRoute !== undefined) student.busRoute = busRoute ? String(busRoute).trim().toUpperCase() : null

      await student.save()

      await DailyRecord.updateMany(
        { rollNo },
        {
          $set: {
            name: student.name,
            grade: student.grade,
            section: student.section,
            busRoute: student.busRoute,
          },
        }
      )
      await syncRouteLogs(todayIso(), [student.busRoute])

      await writeAudit(AuditLog, 'Student updated', `${rollNo}: ${student.name}`)
      res.json({ ok: true, student })
    })
  )

  // Removing a student also removes their dated rows; nothing should keep
  // pointing at a roll number that is no longer on the roster.
  router.delete(
    '/students/:rollNo',
    api(async (req, res) => {
      const rollNo = String(req.params.rollNo).trim().toUpperCase()
      const student = await Student.findOneAndDelete({ rollNo }).lean()
      if (!student) throw httpError(404, `Student with roll number "${rollNo}" not found.`)

      const removed = await DailyRecord.deleteMany({ rollNo })
      await writeAudit(
        AuditLog,
        'Student deleted',
        `${rollNo}: ${student.name} (${student.grade}/${student.section}) · ${removed.deletedCount} day row(s) removed`
      )
      res.json({ ok: true, deleted: true, rows: removed.deletedCount })
    })
  )

  router.post(
    '/messages',
    api(async (req, res) => {
      const {
        type,
        scope,
        sections = [],
        students = [],
        exitTime = null,
        date,
        title,
        body,
      } = req.body || {}

      if (!MESSAGE_TYPES[type]) throw httpError(400, 'Choose a message type.')
      // A broadcast is posted on the broadcast board like an announcement,
      // never sent as a free-standing message.
      if (type === 'broadcast') {
        throw httpError(400, 'Post broadcasts on the Broadcast screen.')
      }
      if (type === 'update' && scope !== 'ALL') {
        throw httpError(400, 'Updates are sent to all class leaders.')
      }

      const subject = String(title || '').trim() || MESSAGE_TYPES[type]
      const text = String(body || '').trim()
      if (subject.length > 120) throw httpError(400, 'Keep the subject under 120 characters.')
      if (text.length < 3) throw httpError(400, 'Write the message you want to send.')
      if (text.length > 1000) throw httpError(400, 'Keep the message under 1000 characters.')

      let targets = []
      let targetLabel = 'Whole School'

      if (scope === 'ALL') {
        targets = await allSections({ Student })
      } else if (scope === 'PU1' || scope === 'PU2') {
        targets = (await allSections({ Student })).filter((row) => row.grade === scope)
        targetLabel = scope
      } else if (scope === 'SECTIONS') {
        if (!Array.isArray(sections) || sections.length === 0) {
          throw httpError(400, 'Pick at least one section.')
        }
        const known = await allSections({ Student })
        // Section letters repeat across grades (11A and 12A both use "A"),
        // so targets are keyed by grade + section.
        const wanted = new Set(
          sections.map((entry) => `${entry.grade}:${entry.section}`)
        )
        targets = known.filter((row) => wanted.has(`${row.grade}:${row.section}`))
        if (targets.length === 0) throw httpError(400, 'Pick at least one section.')
        targetLabel = `Sections: ${targets.map((row) => `${row.grade === 'PU1' ? '11' : '12'}${row.section}`).join(', ')}`
      } else {
        throw httpError(400, 'Choose a target audience.')
      }

      let studentsBySection = new Map()
      if (type === 'authorized-exit') {
        if (!Array.isArray(students) || students.length === 0) {
          throw httpError(400, 'Choose at least one student for the authorized exit.')
        }
        if (exitTime && !/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(String(exitTime))) {
          throw httpError(400, 'Choose a valid exit time.')
        }
        const rollNos = [...new Set(students.map((rollNo) => String(rollNo).trim().toUpperCase()))]
        const studentRows = await Student.find({ rollNo: { $in: rollNos } })
          .select('rollNo name grade section')
          .lean()
        if (studentRows.length !== rollNos.length) {
          throw httpError(400, 'One or more selected students are no longer on the roster.')
        }
        const targetKeys = new Set(targets.map((row) => `${row.grade}:${row.section}`))
        for (const student of studentRows) {
          const key = `${student.grade}:${student.section}`
          if (!targetKeys.has(key)) {
            throw httpError(400, 'Every selected student must belong to a selected class.')
          }
          const rows = studentsBySection.get(key) || []
          rows.push({ rollNo: student.rollNo, name: student.name })
          studentsBySection.set(key, rows)
        }
        targets = targets.filter((row) => studentsBySection.has(`${row.grade}:${row.section}`))
        if (targets.length === 0) {
          throw httpError(400, 'Choose at least one class containing a selected student.')
        }
        targetLabel = `Sections: ${targets
          .map((row) => `${row.grade === 'PU1' ? '11' : '12'}${row.section}`)
          .join(', ')}`
      }

      const day = date || todayIso()
      const sentAt = istClock()

      const shared = {
        date: day,
        title: subject,
        type,
        target: targetLabel,
        sender: INBOX_ROLE_LABEL[req.user?.role] || 'Admin / Coordinator',
        sentBy: req.user?.email || null,
        batchId: randomUUID(),
        body: text,
        sentAt,
      }

      // The same broadcast lands in the class leader inbox and on the class
      // teacher dashboard, so nobody has to forward it by hand.
      const leaderDocs = targets.map((row) => ({
        ...shared,
        grade: row.grade,
        section: row.section,
        acknowledgedAt: null,
        students: studentsBySection.get(`${row.grade}:${row.section}`) || [],
        exitTime: type === 'authorized-exit' ? exitTime : null,
      }))
      const teacherDocs = ['update', 'authorized-exit'].includes(type)
        ? []
        : targets.map((row) => ({
            ...shared,
            grade: row.grade,
            section: row.section,
            readAt: null,
          }))

      // Transport and gate only receive, so the same broadcast lands in their
      // inboxes as one row each.
      const deskDocs = ['update', 'authorized-exit'].includes(type)
        ? []
        : ['TRANSPORT', 'GATE'].map((toRole) => ({
            date: day,
            title: subject,
            body: text,
            fromRole: 'admin',
            fromName: shared.sender,
            fromEmail: shared.sentBy,
            fromContext: 'Admin / Coordinator',
            toRole,
            grade: null,
            section: null,
            sentAt,
            readAt: null,
          }))

      const writes = [LeaderMessage.insertMany(leaderDocs, { ordered: false })]
      if (teacherDocs.length) writes.push(TeacherNotice.insertMany(teacherDocs, { ordered: false }))
      if (deskDocs.length) writes.push(InboxMessage.insertMany(deskDocs, { ordered: false }))
      await Promise.all(writes)

      await writeAudit(
        AuditLog,
        'Message sent',
        `${subject} (${MESSAGE_TYPES[type]}) → ${targetLabel} (${leaderDocs.length} section(s), leaders${
          teacherDocs.length ? ' + teachers' : ''
        })`
      )
      res.status(201).json({
        date: day,
        sent: leaderDocs.length,
        teachers: teacherDocs.length,
        recipients: leaderDocs.length,
        target: targetLabel,
        type,
        title: subject,
      })
    })
  )

  // Outbox for the signed-in admin: last five broadcasts by default, or a
  // title / day lookup when the admin is looking for a particular message.
  router.get(
    '/messages/sent',
    api(async (req, res) => {
      const account = String(req.user?.email || '').trim()
      const titleQuery = String(req.query.q || '').trim()
      const day = String(req.query.date || '').trim()
      const type = String(req.query.type || '').trim()
      const sortOldest = String(req.query.sort || '').toLowerCase() === 'oldest'
      const lookingUp = Boolean(titleQuery || day || type || sortOldest)
      if (type && !MESSAGE_TYPES[type]) throw httpError(400, 'Choose a valid message type.')

      const filter = account
        ? { $or: [{ sentBy: account }, { sentBy: null }, { sentBy: { $exists: false } }] }
        : {}
      // Announcements reach the leaders as inbox rows; they are tracked on the
      // announcement sheet, not in this broadcast outbox.
      filter.announcementId = null
      if (day) filter.date = day
      if (type) filter.type = type
      if (titleQuery) filter.title = { $regex: escapeRegex(titleQuery), $options: 'i' }

      const docs = await LeaderMessage.find(filter)
        .sort({ createdAt: sortOldest ? 1 : -1 })
        .limit(lookingUp ? 2000 : 400)
        .lean()

      const groups = new Map()
      for (const doc of docs) {
        // Broadcasts created before batch ids fall back to a stable composite
        // key so their per-section rows still appear as one message.
        const key =
          doc.batchId ||
          `${doc.date}|${doc.sentAt}|${doc.title}|${doc.target}|${doc.sender || 'Admin / Coordinator'}`
        let group = groups.get(key)
        if (!group) {
          group = {
            id: key,
            batchId: doc.batchId || null,
            title: doc.title,
            body: doc.body || '',
            type: doc.type,
            typeLabel: MESSAGE_TYPES[doc.type] || doc.type,
            target: doc.target,
            sender: doc.sender || 'Admin / Coordinator',
            sentBy: doc.sentBy || null,
            date: doc.date,
            sentAt: doc.sentAt,
            sentAtIst: istClock(doc.createdAt),
            createdAt: doc.createdAt,
            sections: [],
            recipients: [],
            seen: 0,
            acknowledged: 0,
            read: 0,
            teacherRead: 0,
            teacherTotal: 0,
            students: [],
            exitTime: doc.exitTime || null,
          }
          groups.set(key, group)
        }

        const label = `${doc.grade === 'PU1' ? '11' : '12'}${doc.section}`
        group.sections.push(label)
        // Per-section detail so the admin can open one message and see who was
        // reached and who has read it.
        group.recipients.push({
          label,
          grade: doc.grade,
          section: doc.section,
          seenAt: doc.seenAt || null,
          readAt: doc.seenAt || doc.acknowledgedAt || null,
          readBy: doc.seenBy || doc.acknowledgedBy || null,
          seenAt: doc.seenAt || null,
          seenBy: doc.seenBy || null,
          seenByEmail: doc.seenByEmail || null,
          acknowledgedAt: doc.acknowledgedAt || null,
          acknowledgedBy: doc.acknowledgedBy || null,
          acknowledgedByEmail: doc.actionTakenByEmail || null,
          students: doc.students || [],
          exitTime: doc.exitTime || null,
          teacherReadAt: null,
          teacherReadBy: null,
        })
        if (doc.seenAt) group.seen += 1
        if (doc.acknowledgedAt) group.acknowledged += 1
        if (doc.seenAt || doc.acknowledgedAt) group.read += 1
      }

      // Class teacher read state lives on the matching notice row. Newer
      // broadcasts link by batch id; older rows fall back to the same
      // composite key used to group them.
      const noticeDays = [...new Set([...groups.values()].map((group) => group.date).filter(Boolean))]
      if (noticeDays.length > 0) {
        const notices = await TeacherNotice.find({ date: { $in: noticeDays } }).lean()
        for (const notice of notices) {
          const key =
            notice.batchId ||
            `${notice.date}|${notice.sentAt}|${notice.title}|${notice.target}|${
              notice.sender || 'Admin / Coordinator'
            }`
          const group = groups.get(key)
          if (!group) continue
          group.teacherTotal += 1
          if (notice.readAt) group.teacherRead += 1
          const recipient = group.recipients.find(
            (row) => row.grade === notice.grade && row.section === notice.section
          )
          if (recipient) {
            recipient.teacherReadAt = notice.readAt || null
            recipient.teacherReadBy = notice.readBy || null
          }
        }
      }

      const stamp = (group) => `${group.date || ''}T${group.sentAt || '00:00'}`
      const newestFirst = [...groups.values()]
        .map((group) => ({
          ...group,
          sectionCount: group.sections.length,
          sectionsLabel: [...group.sections].sort().join(', '),
          recipients: [...group.recipients].sort((a, b) => a.label.localeCompare(b.label)),
        }))
        .sort((a, b) => stamp(b).localeCompare(stamp(a)))

      const DEFAULT_VISIBLE = 5
      const asked = Number.parseInt(String(req.query.limit || ''), 10)
      const cap = Number.isFinite(asked) && asked > 0 ? Math.min(asked, 100) : DEFAULT_VISIBLE
      const pool = lookingUp ? newestFirst.slice(0, 200) : newestFirst.slice(0, cap)
      const messages = sortOldest ? [...pool].reverse() : pool

      res.json({
        account: account || null,
        total: newestFirst.length,
        shown: messages.length,
        limited: !lookingUp,
        messages,
      })
    })
  )

  // ---- shared inbox -------------------------------------------------------

  const inboxRow = (doc) => ({
    id: String(doc._id),
    kind: 'inbox',
    title: doc.title,
    body: doc.body || '',
    fromName: doc.fromName || 'Daily Check',
    fromRole: doc.fromRole || 'admin',
    fromContext: doc.fromContext || null,
    grade: doc.grade || null,
    section: doc.section || null,
    toAll: Boolean(doc.toAll),
    audioUrl: doc.audioUrl || null,
    audioDuration: doc.audioDuration || null,
    attachmentUrl: doc.attachmentUrl || null,
    attachmentName: doc.attachmentName || null,
    attachmentDuration: doc.attachmentDuration || null,
    imageUrl: doc.imageUrl || null,
    imageName: doc.imageName || null,
    fileUrl: doc.fileKey ? inboxFileUrl(doc.fileKey) : null,
    fileName: doc.fileName || null,
    fileMime: doc.fileMime || null,
    fileSize: doc.fileSize || null,
    sentAt: doc.sentAt,
    sentAtIst: istClock(doc.createdAt),
    readAt: doc.readAt || null,
    readBy: doc.readBy || null,
    at: doc.createdAt ? new Date(doc.createdAt).toISOString() : null,
  })

  const inboxRoleFor = (role) =>
    role === 'teacher'
      ? 'TEACHER'
      : role === 'leader'
        ? 'LEADER'
        : role === 'transport'
          ? 'TRANSPORT'
          : role === 'gate'
            ? 'GATE'
            : role === 'superadmin'
              ? 'SUPERADMIN'
              : 'ADMIN'

  const senderContext = (user) =>
    user.role === 'teacher' || user.role === 'leader'
      ? `${classLabelOf(user.grade, user.section)} · ${INBOX_ROLE_LABEL[user.role]}`
      : INBOX_ROLE_LABEL[user.role] || 'Daily Check'

  // Every dashboard reads its own slice here: the role comes from the signed
  // session, never from the query string.
  router.get(
    '/messages/inbox',
    api(async (req, res) => {
      const user = req.user || {}
      const role = user.role || 'admin'
      // No date means the whole history: the chat keeps every thread, like a
      // messaging app, instead of only the selected day's rows.
      const date = req.query.date ? String(req.query.date) : null
      const scope = date ? { date } : {}
      const wanted = inboxRoleFor(role)

      const direct = await InboxMessage.find({
        ...scope,
        toRole: { $in: [wanted, 'ALL'] },
      })
        .sort({ createdAt: -1 })
        .lean()

      // Class-scoped rows only reach their own section. Group messages carry
      // no section and reach every member of that group.
      const visible = direct.filter((doc) => {
        if (doc.toAll) return true
        if ((role === 'teacher' || role === 'leader') && doc.grade) {
          return doc.grade === user.grade && doc.section === user.section
        }
        return true
      })

      // Two leaders share a role, so "mine" cannot come from the role alone or
      // another class leader's message would look like the viewer's own. Section
      // roles are identified by their class context; the shared desks by email.
      const ownMessage = (doc) => {
        if (doc.fromRole !== role) return false
        if ((role === 'teacher' || role === 'leader') && doc.fromContext) {
          return doc.fromContext === senderContext(user)
        }
        return doc.fromEmail ? doc.fromEmail === user.email : true
      }

      // A chat shows both sides of today's conversation: what arrived and what
      // this role sent. Sending is never counted as unread for the sender, and
      // only this account's own sends are added back as outgoing bubbles.
      const sent = await InboxMessage.find({ ...scope, fromRole: role }).lean()
      const byId = new Map(visible.map((doc) => [String(doc._id), doc]))
      for (const doc of sent) {
        if (ownMessage(doc) && !byId.has(String(doc._id))) byId.set(String(doc._id), doc)
      }

      let unread = visible.filter((doc) => !doc.readAt && !ownMessage(doc)).length
      let items = [...byId.values()].map((doc) => ({
        ...inboxRow(doc),
        mine: ownMessage(doc),
        toRole: doc.toRole,
      }))

      // The teacher inbox also carries the admin broadcasts and the leader's
      // notes, so one screen shows everything addressed to the class teacher.
      if (role === 'teacher') {
        const [notices, notes] = await Promise.all([
          TeacherNotice.find({ ...scope, grade: user.grade, section: user.section }).lean(),
          LeaderNote.find({ ...scope, grade: user.grade, section: user.section }).lean(),
        ])

        unread += notices.filter((notice) => !notice.readAt).length
        unread += notes.filter((note) => !note.readAt).length

        items = [
          ...items,
          ...notices.map((notice) => ({
            id: String(notice._id),
            kind: 'notice',
            title: notice.title,
            body: notice.body,
            fromName: notice.sender || 'Admin / Coordinator',
            fromRole: 'admin',
            fromContext: 'Admin / Coordinator',
            sentAt: notice.sentAt,
            sentAtIst: istClock(notice.createdAt),
            readAt: notice.readAt || null,
            readBy: notice.readBy || null,
            at: notice.createdAt ? new Date(notice.createdAt).toISOString() : null,
          })),
          ...notes.map((note) => ({
            id: String(note._id),
            kind: 'note',
            title: 'Note from the class leader',
            body: note.body,
            fromName: note.author,
            fromRole: 'leader',
            toRole: 'TEACHER',
            fromContext: classLabelOf(user.grade, user.section),
            sentAt: note.sentAt,
            sentAtIst: istClock(note.createdAt),
            readAt: note.readAt || null,
            readBy: note.readBy || null,
            at: note.createdAt ? new Date(note.createdAt).toISOString() : null,
            mine: false,
          })),
        ]

        // The teacher's own messages to the class leader live on the leader
        // message row, so they are added back as outgoing bubbles.
        const teacherSends = await LeaderMessage.find({
          ...scope,
          grade: user.grade,
          section: user.section,
          sentBy: user.email,
        }).lean()
        items = [
          ...items,
          ...teacherSends.map((message) => ({
            id: String(message._id),
            kind: 'leader',
            title: message.title,
            body: message.body || message.title,
            audioUrl: message.audioUrl || null,
            audioDuration: message.audioDuration || null,
            attachmentUrl: message.attachmentUrl || null,
            attachmentName: message.attachmentName || null,
            attachmentDuration: message.attachmentDuration || null,
            imageUrl: message.imageUrl || null,
            imageName: message.imageName || null,
            fileUrl: message.fileKey ? inboxFileUrl(message.fileKey) : null,
            fileName: message.fileName || null,
            fileMime: message.fileMime || null,
            fileSize: message.fileSize || null,
            fromName: message.sender || user.name || 'Class Teacher',
            fromRole: 'teacher',
            toRole: 'LEADER',
            fromContext: classLabelOf(user.grade, user.section),
            sentAt: message.sentAt,
            sentAtIst: istClock(message.createdAt),
            readAt: message.seenAt || message.acknowledgedAt || null,
            readBy: message.seenBy || message.acknowledgedBy || null,
            at: message.createdAt ? new Date(message.createdAt).toISOString() : null,
            mine: true,
          })),
        ]
      }

      // A class leader's chat is the section's leader messages (admin
      // broadcasts and teacher updates) plus anything the leader sent back.
      if (role === 'leader') {
        const [leaderDocs, sectionDoc] = await Promise.all([
          LeaderMessage.find({
            ...scope,
            grade: user.grade,
            section: user.section,
          }).lean(),
          Section.findOne({ grade: user.grade, section: user.section })
            .select('teacher')
            .lean(),
        ])
        const classTeacher = sectionDoc?.teacher || null
        // The class picture, if this leader has already uploaded one, rides
        // along with the announcement so the bubble can show its status.
        // The class picture for an announcement is stored against the
        // announcement itself, so those rows are looked up too.
        const announcementIds = leaderDocs
          .map((message) => message.announcementId)
          .filter(Boolean)
        const uploads = await ClassUpload.find({
          messageId: {
            $in: [...leaderDocs.map((message) => message._id), ...announcementIds],
          },
          grade: user.grade,
          section: user.section,
        }).lean()
        const uploadByMessage = new Map(
          uploads.map((upload) => [String(upload.messageId), upload])
        )
        items = [
          ...items,
          ...leaderDocs.map((message) => {
            const upload =
              uploadByMessage.get(String(message._id)) ||
              (message.announcementId
                ? uploadByMessage.get(String(message.announcementId)) || null
                : null)
            // Older rows predate fromRole, so the section's class teacher is
            // used as the second signal for who sent the message.
            const fromTeacher =
              message.fromRole === 'teacher' ||
              (Boolean(message.sender) && message.sender === classTeacher)
            return {
              id: String(message._id),
              kind: 'leader',
              title: message.title,
              body: message.body || message.title,
              audioUrl: message.audioUrl || null,
              audioDuration: message.audioDuration || null,
              attachmentUrl: message.attachmentUrl || null,
              attachmentName: message.attachmentName || null,
              attachmentDuration: message.attachmentDuration || null,
              imageUrl: message.imageUrl || null,
              imageName: message.imageName || null,
              fileUrl: message.fileKey ? inboxFileUrl(message.fileKey) : null,
              fileName: message.fileName || null,
              fileMime: message.fileMime || null,
              fileSize: message.fileSize || null,
              fromName: message.sender || 'Admin / Coordinator',
              fromRole: fromTeacher ? 'teacher' : 'admin',
              toRole: null,
              fromContext: fromTeacher
                ? message.sender
                : message.sender || 'Admin / Coordinator',
              sentAt: message.sentAt,
              sentAtIst: istClock(message.createdAt),
              readAt: message.seenAt || message.acknowledgedAt || null,
              readBy: message.seenBy || message.acknowledgedBy || null,
              at: message.createdAt ? new Date(message.createdAt).toISOString() : null,
              type: message.type,
              typeLabel: MESSAGE_TYPES[message.type] || message.type,
              students: message.students || [],
              exitTime: message.exitTime || null,
              acknowledgedAt: message.acknowledgedAt || null,
              acknowledgedBy: message.acknowledgedBy || null,
              actionTakenByEmail: message.actionTakenByEmail || null,
              announcementId: message.announcementId
                ? String(message.announcementId)
                : null,
              uploadUrl: upload?.photoUrl || null,
              uploadAt: upload?.uploadedAt ? istClock(upload.uploadedAt) : null,
              uploadBy: upload?.uploadedBy || null,
              uploadByEmail: upload?.uploadedByEmail || null,
              uploadKind: upload?.kind || null,
              mine: false,
            }
          }),
        ]
        unread += leaderDocs.filter((message) => !message.seenAt && !message.acknowledgedAt).length
      }

      items.sort((a, b) =>
        String(b.at || b.sentAt).localeCompare(String(a.at || a.sentAt))
      )

      res.json({ date, role, unread, messages: items })
    })
  )

  // Opening one message marks that single row read. `kind` says which store
  // the row came from; the role is always taken from the session.
  router.post(
    '/messages/inbox/:id/read',
    api(async (req, res) => {
      const user = req.user || {}
      const role = user.role || 'admin'
      const id = req.params.id
      const kind = String(req.body?.kind || 'inbox').toLowerCase()
      if (!/^[0-9a-f]{24}$/i.test(id)) throw httpError(400, 'Unknown message.')

      const readAt = istClock()
      const readBy = user.name || INBOX_ROLE_LABEL[role] || 'Daily Check'

      if (kind === 'inbox') {
        const doc = await InboxMessage.findOne({
          _id: id,
          toRole: { $in: [inboxRoleFor(role), 'ALL'] },
        })
        const otherSection =
          doc?.grade &&
          !doc.toAll &&
          (role === 'teacher' || role === 'leader') &&
          (doc.grade !== user.grade || doc.section !== user.section)
        if (!doc || otherSection) throw httpError(404, 'That message is not in your inbox.')
        if (!doc.readAt) {
          doc.readAt = readAt
          doc.readBy = readBy
          await doc.save()
        }
        res.json({ ok: true, kind, readAt: doc.readAt, readBy: doc.readBy })
        return
      }

      if (kind === 'notice' || kind === 'note') {
        if (role !== 'teacher') {
          throw httpError(403, 'Only the class teacher can read that message.')
        }
        const Model = kind === 'notice' ? TeacherNotice : LeaderNote
        const doc = await Model.findOne({ _id: id, grade: user.grade, section: user.section })
        if (!doc) throw httpError(404, 'That message is not in your inbox.')
        if (!doc.readAt) {
          doc.readAt = readAt
          doc.readBy = await teacherOf(user.grade, user.section)
          await doc.save()
        }
        res.json({ ok: true, kind, readAt: doc.readAt, readBy: doc.readBy })
        return
      }

      if (kind === 'leader') {
        if (role !== 'leader') {
          throw httpError(403, 'Only the class leader can read that message.')
        }
        let doc = await LeaderMessage.findOne({
          _id: id,
          grade: user.grade,
          section: user.section,
        })
        if (!doc) throw httpError(404, 'That message is not in your inbox.')
        // The first open is the viewing record: a clock, the IST date and the
        // exact moment, so the admin can see when this class read it. A second
        // open never rewrites the first view.
        if (!doc.seenAt) {
          const openedAt = new Date()
          const firstView = await LeaderMessage.findOneAndUpdate(
            { _id: doc._id, seenAt: null },
            {
              $set: {
                seenAt: istClockSeconds(openedAt),
                seenOn: openedAt.toLocaleDateString('en-CA', { timeZone: IST }),
                seenStamp: openedAt,
                seenBy: user.name || 'Class Leader',
                seenByEmail: user.email || null,
              },
            },
            { new: true }
          )
          doc = firstView || (await LeaderMessage.findById(doc._id))
        }
        // An announcement message doubles as the announcement's read record:
        // opening it marks the class as having viewed the announcement, which
        // is what the admin and super admin sheets count.
        if (doc.announcementId) {
          const label = classLabelOf(user.grade, user.section)
          await Announcement.updateOne(
            { _id: doc.announcementId, 'classViews.label': { $ne: label } },
            { $push: { classViews: { label, at: new Date() } } }
          )
        }
        res.json({
          ok: true,
          kind,
          readAt: doc.seenAt || doc.acknowledgedAt || null,
          readBy: doc.seenBy || doc.acknowledgedBy || null,
        })
        return
      }

      throw httpError(400, 'Unknown message.')
    })
  )

  router.post(
    '/messages/inbox/:id/acknowledge',
    api(async (req, res) => {
      const user = req.user || {}
      if (user.role !== 'leader') {
        throw httpError(403, 'Only the class leader can acknowledge an authorized exit.')
      }
      const id = String(req.params.id || '')
      if (!/^[0-9a-f]{24}$/i.test(id)) throw httpError(400, 'Unknown message.')
      const message = await LeaderMessage.findOne({
        _id: id,
        grade: user.grade,
        section: user.section,
        type: 'authorized-exit',
      })
      if (!message) throw httpError(404, 'That authorized exit is not in your inbox.')
      const email = String(user.email || '').trim()
      if (
        message.actionTakenByEmail &&
        message.actionTakenByEmail.toLowerCase() !== email.toLowerCase()
      ) {
        throw httpError(409, `This authorized exit was already acknowledged by ${message.actionTakenByEmail}.`)
      }
      if (message.acknowledgedAt) {
        res.json({
          ok: true,
          acknowledgedAt: message.acknowledgedAt,
          acknowledgedBy: message.acknowledgedBy,
          actionTakenByEmail: message.actionTakenByEmail || null,
        })
        return
      }

      const acknowledgedAt = istClockSeconds()
      const acknowledgedBy = user.name || 'Class Leader'
      const saved = await LeaderMessage.findOneAndUpdate(
        {
          _id: message._id,
          grade: user.grade,
          section: user.section,
          type: 'authorized-exit',
          acknowledgedAt: null,
          actionTakenByEmail: message.actionTakenByEmail || null,
        },
        {
          $set: {
            acknowledgedAt,
            acknowledgedBy,
            actionTakenAt: new Date(),
            actionTakenBy: acknowledgedBy,
            actionTakenByEmail: email || null,
          },
        },
        { new: true }
      )
      if (!saved) {
        const latest = await LeaderMessage.findById(message._id).lean()
        if (latest?.actionTakenByEmail && latest.actionTakenByEmail.toLowerCase() !== email.toLowerCase()) {
          throw httpError(409, `This authorized exit was already acknowledged by ${latest.actionTakenByEmail}.`)
        }
        if (!latest?.acknowledgedAt) {
          throw httpError(409, 'Another class leader is acknowledging this authorized exit.')
        }
        res.json({
          ok: true,
          acknowledgedAt: latest.acknowledgedAt,
          acknowledgedBy: latest.acknowledgedBy,
          actionTakenByEmail: latest.actionTakenByEmail || null,
        })
        return
      }

      if (!message.seenAt) {
        const openedAt = new Date()
        await LeaderMessage.updateOne(
          { _id: message._id, seenAt: null },
          {
            $set: {
              seenAt: acknowledgedAt,
              seenOn: openedAt.toLocaleDateString('en-CA', { timeZone: IST }),
              seenStamp: openedAt,
              seenBy: acknowledgedBy,
              seenByEmail: email || null,
            },
          }
        )
      }
      res.json({
        ok: true,
        acknowledgedAt: saved.acknowledgedAt,
        acknowledgedBy: saved.acknowledgedBy,
        actionTakenByEmail: saved.actionTakenByEmail,
      })
    })
  )

  router.post(
    '/messages/inbox',
    api(async (req, res) => {
      const user = req.user || {}
      const role = user.role || 'admin'
      const allowed = INBOX_TARGETS[role] || ['ADMIN']
      const to = String(req.body?.to || '').trim().toUpperCase()
      if (!allowed.includes(to)) throw httpError(400, 'Choose who should receive this message.')

      const body = String(req.body?.body || '').trim()
      // Body can be formatted, so check the visible text, not the markup.
      const plainBody = body.replace(/<[^>]*>/g, ' ').replace(/&nbsp;/g, ' ').trim()

      // A voice message carries a recorded clip instead of typed text. The clip
      // is a real base64 audio payload from the browser's MediaRecorder.
      const voice = req.body?.audio || null
      const file = req.body?.attachment || null
      const photo = req.body?.image || null
      const doc = req.body?.document || null
      if ([voice, file, photo, doc].filter(Boolean).length > 1) {
        throw httpError(400, 'Send one attachment per message.')
      }
      let audioUrl = null
      let audioDuration = null
      if (voice) {
        const match = /^data:(audio\/(?:webm|ogg|mp4|mpeg|wav));base64,([A-Za-z0-9+/=\s]+)$/.exec(
          String(voice.dataUrl || '')
        )
        if (!match) throw httpError(400, 'That recording could not be read. Record it again.')
        const bytes = Buffer.from(match[2].replace(/\s/g, ''), 'base64')
        const seconds = Math.round(Number(voice.duration))
        if (!bytes.length) throw httpError(400, 'That recording is empty. Record it again.')
        if (bytes.length > 6 * 1024 * 1024) {
          throw httpError(400, 'That recording is too long. Keep voice messages under 5 minutes.')
        }
        if (!Number.isFinite(seconds) || seconds < 1 || seconds > 300) {
          throw httpError(400, 'Keep voice messages between 1 second and 5 minutes.')
        }
        const upload = await uploadAudio(bytes, {
          folder: 'daily-check/voice',
          mime: match[1],
          publicId: `voice-${randomUUID()}`,
        })
        audioUrl = upload.url
        audioDuration = seconds
      }

      // An audio file from the device travels separately from a recording: it
      // keeps its own name and length and is stored in its own folder.
      let attachmentUrl = null
      let attachmentName = null
      let attachmentDuration = null
      if (file) {
        const match =
          /^data:(audio\/(?:mpeg|mp3|wav|x-wav|mp4|x-m4a|aac|ogg|webm|flac));base64,([A-Za-z0-9+/=\s]+)$/i.exec(
            String(file.dataUrl || '')
          )
        if (!match) {
          throw httpError(
            400,
            'That audio file is not supported. Use MP3, WAV, M4A, AAC, OGG, WEBM or FLAC.'
          )
        }
        const bytes = Buffer.from(match[2].replace(/\s/g, ''), 'base64')
        if (!bytes.length) throw httpError(400, 'That audio file is empty. Choose another one.')
        if (bytes.length > 5 * 1024 * 1024) {
          throw httpError(400, 'That audio file is larger than 5 MB. Choose a smaller file.')
        }
        const name = String(file.name || '').trim().slice(0, 120) || 'Audio file'
        const seconds = Number(file.duration)
        if (Number.isFinite(seconds) && seconds > 0 && seconds > 1800) {
          throw httpError(400, 'Keep audio files under 30 minutes.')
        }
        const upload = await uploadAudio(bytes, {
          folder: 'daily-check/audio-files',
          mime: match[1].toLowerCase(),
          publicId: `file-${randomUUID()}`,
        })
        attachmentUrl = upload.url
        attachmentName = name
        attachmentDuration =
          Number.isFinite(seconds) && seconds > 0
            ? Math.round(seconds)
            : upload.duration
              ? Math.round(upload.duration)
              : null
      }

      // A photo chosen from the device is uploaded as a normal image and its
      // URL is what every recipient's bubble opens.
      let imageUrl = null
      let imageName = null
      if (photo) {
        const match = /^data:(image\/(?:jpeg|jpg|png|webp));base64,([A-Za-z0-9+/=\s]+)$/i.exec(
          String(photo.dataUrl || '')
        )
        if (!match) {
          throw httpError(400, 'That image is not supported. Use a JPG, PNG or WEBP image.')
        }
        const bytes = Buffer.from(match[2].replace(/\s/g, ''), 'base64')
        if (!bytes.length) throw httpError(400, 'That image is empty. Choose another one.')
        if (bytes.length > 4 * 1024 * 1024) {
          throw httpError(400, 'That image is larger than 4 MB. Choose a smaller image.')
        }
        const mime = match[1].toLowerCase() === 'image/jpg' ? 'image/jpeg' : match[1].toLowerCase()
        const upload = await uploadImage(bytes, {
          folder: 'daily-check/inbox-images',
          mime,
          publicId: `chat-${randomUUID()}`,
        })
        imageUrl = upload.url
        imageName = String(photo.name || '').trim().slice(0, 120) || 'Image'
      }

      // A document is validated by extension, declared mime and its own magic
      // bytes before it is uploaded as a raw file. The database keeps only the
      // resulting URL and metadata.
      let fileKey = null
      let fileName = null
      let fileMime = null
      let fileSize = null
      if (doc) {
        const match = /^data:([^;,]*);base64,([A-Za-z0-9+/=\s]+)$/i.exec(
          String(doc.dataUrl || '')
        )
        if (!match) throw httpError(400, 'That file could not be read. Choose it again.')
        const bytes = Buffer.from(match[2].replace(/\s/g, ''), 'base64')
        const cleanName = String(doc.name || '')
          .replace(/[\\/:*?"<>|\u0000-\u001f]/g, ' ')
          .replace(/\s+/g, ' ')
          .trim()
          .slice(0, 120)
        const extension = cleanName.split('.').pop()?.toLowerCase() || ''
        const spec = DOCUMENT_TYPES[extension]
        if (!cleanName || !spec) {
          throw httpError(
            400,
            'That file type is not supported. Use PDF, DOC, DOCX, XLS, XLSX, PPT, PPTX, TXT or CSV.'
          )
        }
        if (!bytes.length) throw httpError(400, 'That file is empty. Choose another one.')
        if (bytes.length > 5 * 1024 * 1024) {
          throw httpError(400, 'That file is larger than 5 MB. Choose a smaller file.')
        }
        const declaredMime = String(match[1] || '').toLowerCase()
        const mimeOk =
          !declaredMime ||
          declaredMime === 'application/octet-stream' ||
          spec.mimes.includes(declaredMime)
        if (!mimeOk) {
          throw httpError(400, 'That file does not match its type. Choose a valid document.')
        }
        if (!documentLooksValid(extension, bytes)) {
          throw httpError(
            400,
            `That file does not look like a valid ${spec.label}. Choose another file.`
          )
        }
        fileKey = await saveInboxFile(bytes, extension)
        fileName = cleanName
        fileMime = spec.mimes[0]
        fileSize = bytes.length
      }

      if (
        !audioUrl &&
        !attachmentUrl &&
        !imageUrl &&
        !fileKey &&
        (body.length < 3 || plainBody.length < 3)
      ) {
        throw httpError(400, 'Write the message you want to send.')
      }
      if (body.length > 1000) throw httpError(400, 'Keep the message under 1000 characters.')

      const fromName = user.name || INBOX_ROLE_LABEL[role] || 'Daily Check'
      const title = (
        String(req.body?.title || '').trim() ||
        (audioUrl
          ? 'Voice message'
          : attachmentName || imageName || fileName || `Message from ${fromName}`)
      ).slice(0, 120)
      const day = req.body?.date || todayIso()
      const sentAt = istClock()
      const context = senderContext(user)
      const targets =
        to === 'ALL'
          ? ['ADMIN', 'SUPERADMIN', 'TEACHER', 'LEADER', 'TRANSPORT', 'GATE']
          : [to]

      let delivered = 0

      // A class teacher messaging the leader writes the same row the leader
      // inbox reads, so the daily-check message block is satisfied too. An
      // admin or super admin has no single section, so their message reaches
      // every leader through the shared inbox row below instead.
      if (to === 'LEADER' && role === 'teacher') {
        await LeaderMessage.create({
          date: day,
          grade: user.grade,
          section: user.section,
          title,
          type: 'update',
          target: 'Class Leader',
          fromRole: role === 'teacher' ? 'teacher' : 'admin',
          sender: fromName,
          sentBy: user.email || null,
          body,
          audioUrl,
          audioDuration,
          attachmentUrl,
          attachmentName,
          attachmentDuration,
          imageUrl,
          imageName,
          fileKey,
          fileName,
          fileMime,
          fileSize,
          sentAt,
          acknowledgedAt: null,
        })
        delivered += 1
      }

      const docs = targets
        .filter((target) =>
          to === 'LEADER' && role === 'teacher' ? target !== 'LEADER' : true
        )
        .map((toRole) => ({
          date: day,
          title,
          body,
          fromRole: role,
          fromName,
          fromEmail: user.email || null,
          fromContext: context,
          toRole,
          toAll: to === 'ALL',
          audioUrl,
          audioDuration,
          attachmentUrl,
          attachmentName,
          attachmentDuration,
          imageUrl,
          imageName,
          fileKey,
          fileName,
          fileMime,
          fileSize,
          // A group message belongs to the whole group, not to the sender's
          // section, so every member can see it.
          grade:
            to === 'ALL' ? null : ['TEACHER', 'LEADER'].includes(toRole) ? user.grade : null,
          section:
            to === 'ALL' ? null : ['TEACHER', 'LEADER'].includes(toRole) ? user.section : null,
          sentAt,
          readAt: null,
        }))

      if (docs.length > 0) {
        await InboxMessage.insertMany(docs)
        delivered += docs.length
      }

      await writeAudit(AuditLog, 'Message sent', `${title} → ${to} (${delivered} inbox)`)
      res.status(201).json({ ok: true, sent: delivered, target: to, sentAt })
    })
  )

  // Section-wise teacher accountability table.
  router.get(
    '/sections',
    api(async (req, res) => {
      await ensureToday()
      const match = scope(req.query, todayIso())
      const date = match.date
      const isToday = date === todayIso()
      const clock = isToday ? clockNow() : 24 * 60

      const filter = {}
      if (match.grade) filter.grade = match.grade
      if (match.section) filter.section = match.section

      const [sections, entryDocs, groups, messages] = await Promise.all([
        Section.find(filter).sort({ grade: 1, section: 1 }).lean(),
        EntrySection.find({ date, ...filter }).lean(),
        DailyRecord.aggregate([
          { $match: { date } },
          {
            $group: {
              _id: {
                grade: '$grade',
                section: '$section',
                type: '$restrictionType',
                status: '$resolutionStatus',
              },
              count: { $sum: 1 },
            },
          },
        ]),
        LeaderMessage.find({ date, ...filter }).lean(),
      ])

      const counts = new Map()
      for (const group of groups) {
        const key = `${group._id.grade}:${group._id.section}`
        const bucket = counts.get(key) || { exit: {}, entry: {} }
        if (group._id.type === 'exit') bucket.exit[group._id.status] = group.count
        if (group._id.type === 'entry') bucket.entry[group._id.status] = group.count
        counts.set(key, bucket)
      }

      const entryBySection = new Map(
        entryDocs.map((doc) => [`${doc.grade}:${doc.section}`, doc])
      )

      const messagesBySection = new Map()
      for (const message of messages) {
        const key = `${message.grade}:${message.section}`
        const list = messagesBySection.get(key) || []
        list.push(message)
        messagesBySection.set(key, list)
      }

      const rows = sections.map((section) => {
        const key = `${section.grade}:${section.section}`
        const bucket = counts.get(key) || { exit: {}, entry: {} }
        const entryDoc = entryBySection.get(key)

        const exitPending = bucket.exit.pending || 0
        const exitAcknowledged = bucket.exit.acknowledged || 0
        const exitTotal = Object.values(bucket.exit).reduce((sum, value) => sum + value, 0)

        const entryPending = bucket.entry.pending || 0
        const entryTotal = Object.values(bucket.entry).reduce((sum, value) => sum + value, 0)
        let entryStatus = 'pending'
        if (entryDoc?.submittedAt) entryStatus = entryPending > 0 ? 'in-progress' : 'complete'

        const sectionMessages = messagesBySection.get(key) || []
        const readTimes = sectionMessages.map(
          (message) => message.seenAt || message.acknowledgedAt || null
        )
        const read = readTimes.filter(Boolean).length
        const overdue = sectionMessages.filter((message, index) => {
          const sent = toMinutes(message.sentAt)
          const readAt = toMinutes(readTimes[index])
          const slow = readAt !== null && readAt - sent > ACK_WINDOW_MINUTES
          return clock - sent > ACK_WINDOW_MINUTES && (readAt === null || slow)
        }).length

        const leaderAck =
          sectionMessages.length === 0
            ? 'no-messages'
            : read === sectionMessages.length
              ? 'yes'
              : read === 0
                ? 'no'
                : 'partial'

        const ncCount = entryDoc?.ncCount ?? null
        const updatedInNe = Boolean(entryDoc?.updatedInNe)

        return {
          grade: section.grade,
          section: section.section,
          label: `${section.grade === 'PU1' ? '11' : '12'}${section.section}`,
          teacher: section.teacher,
          exit: {
            total: exitTotal,
            pending: exitPending,
            acknowledged: exitAcknowledged,
            done: exitPending === 0,
          },
          entry: {
            status: entryStatus,
            submittedAt: entryDoc?.submittedAt || null,
            pending: entryPending,
            total: entryTotal,
          },
          nc: { count: ncCount, updatedInNe },
          leaderAck: { status: leaderAck, sent: sectionMessages.length, read, overdue },
          needsFollowUp:
            exitPending > 0 || entryStatus === 'pending' || ncCount === null || !updatedInNe,
        }
      })

      rows.sort((a, b) =>
        a.grade === b.grade
          ? a.section.localeCompare(b.section)
          : a.grade.localeCompare(b.grade)
      )

      res.json({ date, rows })
    })
  )

  // ---- class leader inbox ------------------------------------------------

  const clockSeconds = () => istClockSeconds()

  const leaderOf = async (grade, section) =>
    Student.findOne({ grade, section }).sort({ rollNo: 1 }).lean()

  router.get(
    '/inbox',
    api(async (req, res) => {
      const { grade, section } = needSection(req.query)
      const date = req.query.date || todayIso()
      const leader = await leaderOf(grade, section)

      // A message is marked read only when the leader opens it (see
      // POST /messages/inbox/:id/read), never just by listing the inbox.
      const messages = await LeaderMessage.find({ date, grade, section }).lean()

      const list = messages
        .map((message) => ({
          id: String(message._id),
          kind: 'leader',
          type: message.type,
          typeLabel: MESSAGE_TYPES[message.type] || message.type,
          title: message.title,
          sender: message.sender || 'Admin / Coordinator',
          body: message.body || message.title,
          students: (message.students || []).map((student) => student.name),
          exitTime: message.exitTime || null,
          sentAt: message.sentAt,
          sentAtIst: istClock(message.createdAt),
          status: message.seenAt || message.acknowledgedAt ? 'read' : 'unread',
          seenAt: message.seenAt || null,
          readAt: message.seenAt || message.acknowledgedAt || null,
          readBy: message.seenBy || message.acknowledgedBy || null,
        }))
        .sort((a, b) => {
          if (a.status !== b.status) return a.status === 'unread' ? -1 : 1
          return (toMinutes(b.sentAt) || 0) - (toMinutes(a.sentAt) || 0)
        })

      res.json({
        date,
        grade,
        section,
        label: `${grade === 'PU1' ? '11' : '12'}${section}`,
        leader: leader ? { rollNo: leader.rollNo, name: leader.name } : null,
        counts: {
          unread: list.filter((message) => message.status === 'unread').length,
          read: list.filter((message) => message.status === 'read').length,
          total: list.length,
        },
        messages: list,
      })
    })
  )

  // The class picture a leader uploads once the announcement is open. The
  // file goes to Cloudinary like every other photo; the row links it to the
  // announcement and the class so the admin tracking sheet can open it.
  // A leader's proof of receipt for one message: a class picture for an
  // announcement, a screenshot for a broadcast. Both reuse the Cloudinary
  // upload helper and keep one row per message per class, so a re-upload
  // replaces that class's own file.
  const claimClassUpload = async ({ messageId, date, title, kind, user, label }) => {
    const key = { messageId, grade: user.grade, section: user.section }
    const accountEmail = String(user.email || '').trim()
    if (!accountEmail) throw httpError(403, 'Sign in with a class leader account to upload proof.')

    const existing = await ClassUpload.findOne(key).lean()
    const existingEmail = String(existing?.uploadedByEmail || '').trim()
    const sameLeader =
      existingEmail && existingEmail.toLowerCase() === accountEmail.toLowerCase()
    if (existingEmail && !sameLeader) {
      throw httpError(409, `This item was already handled by ${existingEmail}.`)
    }
    if (
      existing &&
      !existingEmail &&
      (existing.photoUrl || (existing.photos || []).length > 0)
    ) {
      throw httpError(409, 'This item already has proof from another class leader.')
    }

    const ownerEmail = existingEmail || accountEmail
    try {
      await ClassUpload.findOneAndUpdate(
        {
          ...key,
          $or: [
            { uploadedByEmail: ownerEmail },
            { uploadedByEmail: null },
            { uploadedByEmail: '' },
          ],
        },
        {
          $set: {
            uploadedBy: user.name || 'Class Leader',
            uploadedByEmail: ownerEmail,
          },
          $setOnInsert: {
            ...key,
            date,
            batchId: null,
            title,
            kind,
            label,
          },
        },
        { upsert: true, new: true, setDefaultsOnInsert: true, runValidators: true }
      ).lean()
    } catch (error) {
      if (error?.code === 11000) {
        throw httpError(409, 'Another class leader has already started this upload.')
      }
      throw error
    }
    return { key, ownerEmail }
  }

  const releaseClassUploadClaim = (claim) =>
    ClassUpload.updateOne(
      {
        ...claim.key,
        uploadedByEmail: claim.ownerEmail,
        photoUrl: null,
        'photos.0': { $exists: false },
      },
      { $unset: { uploadedBy: 1, uploadedByEmail: 1 } }
    )

  const classUploadRoute = ({ type, kind, folder, prefix, noun, audit }) =>
    api(async (req, res) => {
      const user = req.user || {}
      if (user.role !== 'leader') {
        throw httpError(403, `Only the class leader uploads the ${noun}.`)
      }
      if (!/^[0-9a-f]{24}$/i.test(req.params.id)) throw httpError(400, 'Unknown message.')

      const message = await LeaderMessage.findOne({
        _id: req.params.id,
        grade: user.grade,
        section: user.section,
      }).lean()
      if (!message) throw httpError(404, 'That message is not in your inbox.')
      if (message.type !== type) {
        throw httpError(400, `Only ${type === 'announcement' ? 'an' : 'a'} ${type} takes a ${noun}.`)
      }
      if (!message.seenAt && !message.acknowledgedAt) {
        throw httpError(400, `Open the ${type} before uploading the ${noun}.`)
      }

      const { image } = req.body || {}
      const match = String(image || '').match(
        /^data:image\/(png|jpe?g|webp|gif);base64,([A-Za-z0-9+/=]+)$/
      )
      if (!match) throw httpError(400, 'Choose a JPG, PNG, WEBP or GIF image to upload.')

      const bytes = Buffer.from(match[2], 'base64')
      if (bytes.length > 6 * 1024 * 1024) {
        throw httpError(413, 'That image is too large. Choose another one.')
      }
      const mime =
        match[1] === 'png'
          ? 'image/png'
          : match[1] === 'webp'
            ? 'image/webp'
            : match[1] === 'gif'
              ? 'image/gif'
              : 'image/jpeg'

      const label = classLabelOf(user.grade, user.section)
      const proofId = message.announcementId || message._id
      const claim = await claimClassUpload({
        messageId: proofId,
        date: message.date,
        title: message.title,
        kind,
        user,
        label,
      })
      let upload
      try {
        upload = await uploadImage(bytes, {
          folder,
          publicId: `${prefix}-${proofId}-${user.grade}-${user.section}`,
          mime,
          overwrite: true,
        })
      } catch (error) {
        await releaseClassUploadClaim(claim)
        throw error
      }

      const doc = await ClassUpload.findOneAndUpdate(
        { ...claim.key, uploadedByEmail: claim.ownerEmail },
        {
          $set: {
            date: message.date,
            batchId: message.batchId || null,
            title: message.title,
            kind,
            label,
            photoUrl: upload.url,
            photoPublicId: upload.publicId,
            bytes: upload.bytes,
            uploadedBy: user.name || 'Class Leader',
            uploadedByEmail: claim.ownerEmail,
            uploadedAt: new Date(),
          },
          $setOnInsert: {
            ...claim.key,
          },
        },
        { upsert: true, new: true, setDefaultsOnInsert: true }
      ).lean()

      await writeAudit(AuditLog, audit, `${label}: ${message.title} · ${upload.url}`)

      res.status(201).json({
        ok: true,
        upload: {
          url: doc.photoUrl,
          at: istClock(doc.uploadedAt),
          by: doc.uploadedBy,
          byEmail: doc.uploadedByEmail,
          date: doc.date,
          kind: doc.kind,
        },
      })
    })

  router.post(
    '/leader/announcements/:id/picture',
    classUploadRoute({
      type: 'announcement',
      kind: 'picture',
      folder: 'daily-check/class-pictures',
      prefix: 'class',
      noun: 'class picture',
      audit: 'Class picture uploaded',
    })
  )

  // A class leader's proof for a board post: a class picture for an
  // announcement, a screenshot for a broadcast. The upload is tied to that
  // post, so the tracking sheet shows it only for the post it belongs to.
  router.post(
    ['/leader/announcements/:id/class-photo', '/leader/broadcasts/:id/screenshot'],
    api(async (req, res) => {
      const user = req.user || {}
      if (user.role !== 'leader') {
        throw httpError(403, 'Only the class leader uploads the proof.')
      }
      if (!/^[0-9a-f]{24}$/i.test(req.params.id)) throw httpError(400, 'Unknown post.')

      const announcement = await Announcement.findById(req.params.id).lean()
      if (!announcement) throw httpError(404, 'That post is no longer on the board.')

      // An announcement takes a class picture, a broadcast a screenshot; both
      // are picked from the device, never taken with the camera.
      const kind = announcement.kind === 'broadcast' ? 'screenshot' : 'picture'
      const noun = kind === 'screenshot' ? 'screenshot' : 'photo'

      const { image, images, note } = req.body || {}
      const text = String(note ?? '').trim()
      if (text.length > 500) throw httpError(400, 'Keep the description under 500 characters.')

      const label = classLabelOf(user.grade, user.section)
      const existing = await ClassUpload.findOne({
        messageId: announcement._id,
        grade: user.grade,
        section: user.section,
      }).lean()

      // A class leader sends one or several photos for the same announcement;
      // each one is uploaded separately and added to the class's list.
      const incoming = Array.isArray(images) ? images : image ? [image] : []
      if (incoming.length > 8) {
        throw httpError(400, `Add up to 8 ${noun}s at a time.`)
      }
      const hasExistingProof = Boolean(existing?.photoUrl || (existing?.photos || []).length)
      if (incoming.length === 0 && !hasExistingProof) {
        throw httpError(400, 'Choose a JPG, PNG, WEBP or GIF image to upload.')
      }

      const prepared = incoming.map((entry) => {
        const match = String(entry || '').match(
          /^data:image\/(png|jpe?g|webp|gif);base64,([A-Za-z0-9+/=]+)$/
        )
        if (!match) throw httpError(400, 'Choose JPG, PNG, WEBP or GIF images to upload.')

        const bytes = Buffer.from(match[2], 'base64')
        if (bytes.length > 6 * 1024 * 1024) {
          throw httpError(413, 'One of those photos is too large. Choose another one.')
        }
        const mime =
          match[1] === 'png'
            ? 'image/png'
            : match[1] === 'webp'
              ? 'image/webp'
              : match[1] === 'gif'
                ? 'image/gif'
                : 'image/jpeg'
        return { bytes, mime }
      })

      const title =
        announcement.title ||
        announcement.caption ||
        (kind === 'screenshot' ? 'Broadcast screenshot' : 'Announcement photo')
      const claim = await claimClassUpload({
        messageId: announcement._id,
        date: istDateOf(announcement.createdAt),
        title,
        kind,
        user,
        label,
      })

      const stamp = Date.now().toString(36)
      const added = []
      try {
        for (const [index, entry] of prepared.entries()) {
          const upload = await uploadImage(entry.bytes, {
            folder:
              kind === 'screenshot'
                ? 'daily-check/broadcast-proofs'
                : 'daily-check/class-pictures',
            publicId: `${kind === 'screenshot' ? 'broadcast' : 'ann'}-${announcement._id}-${user.grade}-${user.section}-${stamp}-${index}`,
            mime: entry.mime,
          })
          added.push({
            url: upload.url,
            publicId: upload.publicId,
            bytes: upload.bytes,
            uploadedAt: new Date(),
          })
        }
      } catch (error) {
        await releaseClassUploadClaim(claim)
        throw error
      }

      // A photo uploaded before this class sent more than one lives only on the
      // single link; add it to the list first so nothing disappears from view.
      const legacy =
        existing?.photoUrl && !(existing.photos || []).length
          ? [
              {
                url: existing.photoUrl,
                publicId: existing.photoPublicId,
                bytes: existing.bytes || 0,
                uploadedAt: existing.uploadedAt || new Date(),
              },
            ]
          : []
      const pushed = [...legacy, ...added]

      const doc = await ClassUpload.findOneAndUpdate(
        { ...claim.key, uploadedByEmail: claim.ownerEmail },
        {
          $set: {
            date: istDateOf(announcement.createdAt),
            batchId: null,
            title,
            kind,
            label,
            note: text,
            // The first photo stays the single link older screens read.
            ...(added.length
              ? {
                  photoUrl: existing?.photoUrl || added[0].url,
                  photoPublicId: existing?.photoPublicId || added[0].publicId,
                  bytes: existing?.bytes || added[0].bytes,
                }
              : null),
            uploadedBy: user.name || 'Class Leader',
            uploadedByEmail: claim.ownerEmail,
            uploadedAt: new Date(),
          },
          ...(pushed.length ? { $push: { photos: { $each: pushed } } } : null),
          $setOnInsert: {
            ...claim.key,
          },
        },
        { upsert: true, new: true, setDefaultsOnInsert: true }
      ).lean()

      await writeAudit(
        AuditLog,
        kind === 'screenshot'
          ? added.length > 1
            ? 'Broadcast screenshots uploaded'
            : 'Broadcast screenshot uploaded'
          : added.length > 1
            ? 'Announcement class photos uploaded'
            : 'Announcement class photo uploaded',
        `${label}: ${announcement.title || announcement.caption || 'Board post'} · ${added.length || 0} file(s)`
      )

      res.status(201).json({
        ok: true,
        upload: {
          url: doc.photoUrl,
          urls: (doc.photos || []).map((photo) => photo.url),
          added: added.length,
          at: istClock(doc.uploadedAt),
          by: doc.uploadedBy,
          byEmail: doc.uploadedByEmail,
          note: doc.note || '',
          date: doc.date,
        },
      })
    })
  )

  // ---- class leader workspace -------------------------------------------

  const leaderName = async (grade, section) => {
    const leader = await leaderOf(grade, section)
    return leader?.name || 'Class Leader'
  }

  const busTiming = (busRoutes, settings) => {
    const busByRoute = new Map(busRoutes.map((route) => [route.route, route]))
    return (record) => {
      const bus = busByRoute.get(record.busRoute)
      const arrival = toMinutes(bus?.arrivalTime)
      const cutoff = toMinutes(
        settings.routeCutoffs?.[record.busRoute] || settings.busCutoff || DEFAULT_BUS_CUTOFF
      )
      return {
        rollNo: record.rollNo,
        name: record.name,
        route: record.busRoute,
        arrivalTime: bus?.arrivalTime || null,
        minutesLate:
          arrival === null || arrival === undefined
            ? null
            : Math.max(0, arrival - cutoff),
      }
    }
  }

  const noteRow = (note) => ({
    id: String(note._id),
    kind: note.kind,
    body: note.body,
    author: note.author,
    sentAt: note.sentAt,
    sentAtIst: istClock(note.createdAt),
    readAt: note.readAt || null,
    readBy: note.readBy || null,
  })

  // One read gives the leader everything the overview and the detail pages
  // need, so the dashboard does not make five round trips.
  router.get(
    '/leader/today',
    api(async (req, res) => {
      await ensureToday()
      const { grade, section } = needSection(req.query)
      const date = req.query.date || todayIso()
      const settings = await loadSettings(Settings)

      const [records, entryDoc, messages, teacher, busRoutes, notes, leader] =
        await Promise.all([
          DailyRecord.find({ date, grade, section }).lean(),
          EntrySection.findOne({ date, grade, section }).lean(),
          LeaderMessage.find({ date, grade, section }).lean(),
          teacherOf(grade, section),
          BusLog.find({ date }).lean(),
          LeaderNote.find({ date, grade, section }).sort({ createdAt: 1 }).lean(),
          leaderOf(grade, section),
        ])

      const toLateBus = busTiming(busRoutes, settings)

      const attendance = { present: 0, late: 0, absent: 0 }
      for (const record of records) attendance[record.attendance] += 1

      // Derive lateness from each route's arrival against its own cut-off so
      // every dashboard agrees with transport, even after the cut-off changes.
      const lateRoutes = new Set(
        busRoutes
          .filter((bus) => {
            if (bus.overrideLate === true) return true
            if (bus.overrideLate === false) return false
            const arrival = toMinutes(bus.arrivalTime)
            const cutoffMin = toMinutes(
              settings.routeCutoffs?.[bus.route] || settings.busCutoff
            )
            return arrival !== null && arrival > cutoffMin
          })
          .map((bus) => bus.route)
      )

      const lateBuses = records
        .filter((record) => record.rider !== false && lateRoutes.has(record.busRoute))
        .map(toLateBus)
        .sort((a, b) => (b.minutesLate || 0) - (a.minutesLate || 0))

      const exit = records
        .filter((record) => record.restrictionType === 'exit')
        .map((record) => ({
          rollNo: record.rollNo,
          name: record.name,
          reason: record.restrictionReason,
          status: record.resolutionStatus,
          untilResolved: Boolean(record.restrictionUntilResolved),
          endDate: record.restrictionEndDate,
          acknowledgedBy: record.acknowledgedBy,
          acknowledgedAt: record.acknowledgedAt,
          note: record.resolutionNote,
        }))

      const entry = records
        .filter(
          (record) =>
            record.restrictionType === 'entry' && record.resolutionStatus === 'pending'
        )
        .map((record) => ({
          rollNo: record.rollNo,
          name: record.name,
          subjects: record.pendingSubjects?.length
            ? record.pendingSubjects
            : (record.restrictionReason || '')
                .split(',')
                .map((item) => item.trim())
                .filter(Boolean),
          handover: Boolean(record.handover),
          handoverAt: record.handoverAt,
        }))

      const exitOpen = exit.filter((row) => ['pending', 'acknowledged'].includes(row.status))
      const unread = messages.filter(
        (message) => !message.seenAt && !message.acknowledgedAt
      ).length
      // Only the class teacher's own message satisfies the daily-check block;
      // admin broadcasts also live in LeaderMessage and must not count.
      const fromTeacher = messages.filter((message) => message.sender === teacher)

      res.json({
        date,
        grade,
        section,
        label: `${grade === 'PU1' ? '11' : '12'}${section}`,
        teacher,
        leader: leader?.name || null,
        cutoff: settings.busCutoff,
        routeCutoffs: settings.routeCutoffs || {},
        stats: {
          roster: records.length,
          present: attendance.present,
          late: attendance.late,
          absent: attendance.absent,
          busLate: lateBuses.length,
          exitOpen: exitOpen.length,
          exitTotal: exit.length,
          entryPending: entry.length,
          messages: messages.length,
          unread,
          teacherMessages: fromTeacher.length,
        },
        nc: {
          count: entryDoc?.ncCount ?? null,
          updatedInNe: Boolean(entryDoc?.updatedInNe),
        },
        check: { submittedAt: entryDoc?.submittedAt || null },
        lateBuses,
        exit,
        entry,
        notes: notes.map(noteRow),
      })
    })
  )

  // The full class list, with attendance that the leader can edit for today.
  router.get(
    '/leader/register',
    api(async (req, res) => {
      await ensureToday()
      const { grade, section } = needSection(req.query)
      const date = req.query.date || todayIso()

      const records = await DailyRecord.find({ date, grade, section })
        .sort({ rollNo: 1 })
        .select(
          '-_id rollNo name attendance busRoute busLate rider ' +
            'restrictionType restrictionReason resolutionStatus handover'
        )
        .lean()

      res.json({
        date,
        grade,
        section,
        label: `${grade === 'PU1' ? '11' : '12'}${section}`,
        today: todayIso(),
        rows: records,
      })
    })
  )

  router.post(
    '/leader/attendance/:rollNo',
    api(async (req, res) => {
      const { grade, section } = needSection(req.body || {})
      const date = todayIso()
      const status = req.body?.status
      if (!['present', 'late', 'absent'].includes(status)) {
        throw httpError(400, 'Attendance must be present, late or absent.')
      }

      const rollNo = String(req.params.rollNo).toUpperCase()
      const record = await DailyRecord.findOne({ date, grade, section, rollNo }).lean()
      if (!record) throw httpError(404, 'That student is not in today’s register.')

      await DailyRecord.updateOne(
        { date, grade, section, rollNo },
        { $set: { attendance: status } }
      )

      const leader = await leaderName(grade, section)
      await writeAudit(
        AuditLog,
        'Attendance marked',
        `${grade}/${section}: ${rollNo} ${status} by ${leader}`
      )

      res.json({ ok: true, date, rollNo, attendance: status })
    })
  )

  // A short class trend: attendance, bus lateness, exit restrictions and NC.
  router.get(
    '/leader/trend',
    api(async (req, res) => {
      const { grade, section } = needSection(req.query)
      const days = Math.min(Math.max(Number(req.query.days) || 7, 3), 14)
      // The trend ends on the selected date, so older windows stay reachable.
      const end = req.query.date || todayIso()
      const sinceDate = new Date(`${end}T12:00:00`)
      sinceDate.setDate(sinceDate.getDate() - (days * 2 + 2))
      const since = sinceDate.toLocaleDateString('en-CA')

      const groups = await DailyRecord.aggregate([
        { $match: { grade, section, date: { $gte: since, $lte: end } } },
        {
          $group: {
            _id: '$date',
            roster: { $sum: 1 },
            present: { $sum: { $cond: [{ $eq: ['$attendance', 'present'] }, 1, 0] } },
            late: { $sum: { $cond: [{ $eq: ['$attendance', 'late'] }, 1, 0] } },
            absent: { $sum: { $cond: [{ $eq: ['$attendance', 'absent'] }, 1, 0] } },
            busLate: { $sum: { $cond: ['$busLate', 1, 0] } },
            exit: { $sum: { $cond: [{ $eq: ['$restrictionType', 'exit'] }, 1, 0] } },
          },
        },
        { $sort: { _id: -1 } },
        { $limit: days },
      ])

      const dates = groups.map((group) => group._id)
      const ncDocs = dates.length
        ? await EntrySection.find({ grade, section, date: { $in: dates } })
            .select('date ncCount updatedInNe')
            .lean()
        : []
      const ncByDate = new Map(ncDocs.map((doc) => [doc.date, doc]))

      const rows = groups
        .map((group) => ({
          date: group._id,
          roster: group.roster,
          present: group.present,
          late: group.late,
          absent: group.absent,
          busLate: group.busLate,
          exit: group.exit,
          nc: ncByDate.get(group._id)?.ncCount ?? null,
        }))
        .reverse()

      res.json({ grade, section, days, rows })
    })
  )

  router.get(
    '/leader/notes',
    api(async (req, res) => {
      const { grade, section } = needSection(req.query)
      const date = req.query.date || todayIso()
      const notes = await LeaderNote.find({ date, grade, section })
        .sort({ createdAt: 1 })
        .lean()
      res.json({ date, notes: notes.map(noteRow) })
    })
  )

  router.post(
    '/leader/notes',
    api(async (req, res) => {
      const { grade, section } = needSection(req.body || {})
      const date = req.body?.date || todayIso()
      const kind = ['attendance', 'exit', 'general'].includes(req.body?.kind)
        ? req.body.kind
        : 'general'
      const body = String(req.body?.body || '').trim()
      if (body.length < 3) throw httpError(400, 'Write a short note for the class teacher.')
      if (body.length > 600) throw httpError(400, 'Keep the note under 600 characters.')

      const author = await leaderName(grade, section)
      const now = new Date()
      const sentAt = `${String(now.getHours()).padStart(2, '0')}:${String(
        now.getMinutes()
      ).padStart(2, '0')}`

      const note = await LeaderNote.create({
        date,
        grade,
        section,
        author,
        kind,
        body,
        sentAt,
      })

      await writeAudit(
        AuditLog,
        'Leader note sent',
        `${grade}/${section}: ${author}: ${body.slice(0, 80)}`
      )

      res.json({ ok: true, note: noteRow(note) })
    })
  )

  // ---- class teacher -----------------------------------------------------

  const teacherOf = async (grade, section) => {
    const doc = await Section.findOne({ grade, section }).lean()
    return doc?.teacher || 'Class Teacher'
  }

  const needSection = (source) => {
    const grade = source?.grade
    const section = source?.section
    if (!grade || !section) throw httpError(400, 'Teacher section is missing.')
    return { grade, section }
  }

  const nowClock = () => istClock()

  const messageStatus = (message, clock) => {
    if (!message) return null
    if (message.seenAt || message.acknowledgedAt) return 'read'
    const sent = toMinutes(message.sentAt)
    if (clock - sent > ACK_WINDOW_MINUTES) return 'overdue'
    return 'sent'
  }

  // A student's NC count is how many NCs are still standing: an NC given on
  // any day stays with the student until it is reduced, so the tracker and
  // the coordinator's roster list everyone who currently carries one.
  const outstandingNcs = async ({ grade, section, upTo, rollNos = null }) => {
    const filter = { grade, section, ncCount: { $gt: 0 } }
    if (upTo) filter.date = { $lte: upTo }
    if (rollNos) filter.rollNo = { $in: rollNos }
    const rows = await DailyRecord.find(filter)
      .select('rollNo name ncCount ncReason date')
      .sort({ date: 1 })
      .lean()

    const totals = new Map()
    for (const row of rows) {
      const total = totals.get(row.rollNo) || {
        rollNo: row.rollNo,
        name: row.name,
        count: 0,
        reason: null,
      }
      total.count += Number(row.ncCount) || 0
      // The newest reason is the one the tracker shows for the student.
      if (row.ncReason) total.reason = row.ncReason
      total.name = row.name || total.name
      totals.set(row.rollNo, total)
    }
    return totals
  }

  router.get(
    '/teacher/today',
    api(async (req, res) => {
      await ensureToday()
      const { grade, section } = needSection(req.query)
      const date = req.query.date || todayIso()
      const settings = await loadSettings(Settings)

      // The "class leader message" block is the teacher's own message. Admin
      // broadcasts also land in LeaderMessage, so they must not be mistaken for
      // the teacher's message or satisfy the close check.
      const teacher = await teacherOf(grade, section)
      const [records, entryDoc, latestMessage, busRoutes, sectionNc, dayMessages] = await Promise.all([
        DailyRecord.find({ date, grade, section }).lean(),
        EntrySection.findOne({ date, grade, section }).lean(),
        LeaderMessage.findOne({ date, grade, section, sender: teacher })
          .sort({ sentAt: -1 })
          .lean(),
        BusLog.find({ date }).lean(),
        SectionNc ? SectionNc.findOne({ date, grade, section }).lean() : null,
        LeaderMessage.find({ date, grade, section }).sort({ sentAt: -1 }).lean(),
      ])

      // The uploaded rows are labelled with the latest message of the day for
      // the class: Announcement, Broadcast, Update or Authorized Exit. Those
      // are the only four labels, and a day with no message stays blank.
      const adminMessage = dayMessages.find((message) => MESSAGE_TYPES[message.type]) || null
      const adminCategory = adminMessage ? MESSAGE_TYPES[adminMessage.type] || null : null

      const busByRoute = new Map(busRoutes.map((route) => [route.route, route]))

      // Lateness follows the bus arrival against that route's cut-off (or the
      // transport override), not a stored per-student flag.
      const lateRoutes = new Set(
        busRoutes
          .filter((bus) => {
            if (bus.overrideLate === true) return true
            if (bus.overrideLate === false) return false
            const arrival = toMinutes(bus.arrivalTime)
            const cutoffMin = toMinutes(
              settings.routeCutoffs?.[bus.route] || settings.busCutoff
            )
            return arrival !== null && arrival > cutoffMin
          })
          .map((bus) => bus.route)
      )

      const lateBuses = records
        .filter((record) => record.rider !== false && lateRoutes.has(record.busRoute))
        .map((record) => {
          const bus = busByRoute.get(record.busRoute)
          const arrival = toMinutes(bus?.arrivalTime)
          const cutoffMin = toMinutes(
            settings.routeCutoffs?.[record.busRoute] || settings.busCutoff
          )
          return {
            rollNo: record.rollNo,
            name: record.name,
            route: record.busRoute,
            arrivalTime: bus?.arrivalTime || null,
            minutesLate:
              arrival === null || arrival === undefined
                ? null
                : Math.max(0, arrival - cutoffMin),
          }
        })
        .sort((a, b) => (b.minutesLate || 0) - (a.minutesLate || 0))

      const exitRecords = records.filter((record) => record.restrictionType === 'exit')
      const repeat = await DailyRecord.aggregate([
        {
          $match: {
            rollNo: { $in: exitRecords.map((record) => record.rollNo) },
            restrictionType: 'exit',
            resolutionStatus: 'resolved',
          },
        },
        { $group: { _id: '$rollNo', count: { $sum: 1 } } },
      ])
      const repeatMap = new Map(repeat.map((row) => [row._id, row.count]))

      const exit = exitRecords.map((record) => ({
        rollNo: record.rollNo,
        name: record.name,
        reason: record.restrictionReason,
        status: record.resolutionStatus,
        repeatResolutions: repeatMap.get(record.rollNo) || 0,
        untilResolved: Boolean(record.restrictionUntilResolved),
        endDate: record.restrictionEndDate,
        note: record.resolutionNote,
        approver: record.excusedApprover,
        acknowledgedBy: record.acknowledgedBy,
        acknowledgedAt: record.acknowledgedAt,
        uploadAcknowledgedBy: record.uploadAcknowledgedBy || null,
        uploadAcknowledgedAt: record.uploadAcknowledgedAt || null,
      }))

      const entry = records
        .filter((record) => record.restrictionType === 'entry' && record.resolutionStatus === 'pending')
        .map((record) => ({
          rollNo: record.rollNo,
          name: record.name,
          subjects: record.pendingSubjects?.length
            ? record.pendingSubjects
            : (record.restrictionReason || '').split(',').map((item) => item.trim()).filter(Boolean),
          handover: Boolean(record.handover),
          handoverAt: record.handoverAt,
          note: record.resolutionNote,
          uploadAcknowledgedBy: record.uploadAcknowledgedBy || null,
          uploadAcknowledgedAt: record.uploadAcknowledgedAt || null,
        }))

      // An NC nobody reduced follows the student: every earlier standing NC is
      // added to today's count, so the sheet and the tracker agree.
      const carriedRows = await DailyRecord.aggregate([
        { $match: { grade, section, date: { $lt: date }, ncCount: { $gt: 0 } } },
        { $sort: { date: 1 } },
        {
          $group: {
            _id: '$rollNo',
            count: { $sum: '$ncCount' },
            reason: { $last: '$ncReason' },
          },
        },
      ])
      const carriedByRoll = new Map(carriedRows.map((row) => [row._id, row]))

      const attendance = records
        .map((record) => {
          const carried = carriedByRoll.get(record.rollNo)
          const carriedCount = Number(carried?.count) || 0
          const ownCount = Number(record.ncCount) || (record.ncFlag ? 1 : 0)
          return {
            rollNo: record.rollNo,
            name: record.name,
            attendance: record.attendance,
            ncFlag: Boolean(record.ncFlag) || carriedCount > 0,
            ncCount: ownCount + carriedCount,
            ncReason: record.ncReason || carried?.reason || null,
            ncCarried: carriedCount,
          }
        })
        .sort((a, b) => a.rollNo.localeCompare(b.rollNo))

      const attendanceSummary = {
        present: attendance.filter((row) => row.attendance === 'present').length,
        absent: attendance.filter((row) => row.attendance === 'absent').length,
        late: attendance.filter((row) => row.attendance === 'late').length,
        nc: attendance.filter((row) => row.ncFlag).length,
      }

      const adminRows = records
        .filter((record) => record.restrictionType === 'exit' || record.restrictionType === 'entry')
        .map((record) => ({
          type: record.restrictionType,
          rollNo: record.rollNo,
          name: record.name,
          detail:
            record.restrictionType === 'exit'
              ? record.restrictionReason || 'Exit restriction'
              : record.pendingSubjects?.length
                ? record.pendingSubjects.join(', ')
                : record.restrictionReason || 'All subjects',
          // The pending subjects as a list, so the teacher's admin-data sheet
          // can clear them without re-reading the joined detail text.
          subjects: record.pendingSubjects || [],
          // A handover stays visible until the teacher sets an outcome on the
          // row, so a later status always wins over the handover flag.
          status:
            record.restrictionType === 'entry' &&
            record.handover &&
            record.resolutionStatus === 'pending'
              ? 'handed over'
              : record.resolutionStatus,
          // The label shown on the teacher's Admin data sheet. Null means the
          // admin sent no message for this section on this date.
          category: adminCategory,
          messageType: adminMessage?.type || null,
          messageTitle: adminMessage?.title || null,
          messageSentAt: adminMessage?.sentAt || null,
          acknowledgedAt: record.uploadAcknowledgedAt || null,
          acknowledgedBy: record.uploadAcknowledgedBy || null,
        }))
        .sort((a, b) => a.rollNo.localeCompare(b.rollNo))

      const selectedNcRollNos = [
        ...new Set(
          (sectionNc?.students || [])
            .map((rollNo) => String(rollNo || '').trim().toUpperCase())
            .filter(Boolean)
        ),
      ]
      const selectedNcRoster = selectedNcRollNos.length
        ? await Student.find({ rollNo: { $in: selectedNcRollNos } }).select('rollNo name').lean()
        : []
      const recordsByRoll = new Map(records.map((record) => [record.rollNo, record]))
      const rosterByRoll = new Map(selectedNcRoster.map((student) => [student.rollNo, student]))
      // Every NC still standing is listed, whichever day it was given on.
      const ncTotals = await outstandingNcs({ grade, section, upTo: date })
      const ncStudentMap = new Map(
        [...ncTotals.values()].map((total) => [
          total.rollNo,
          {
            rollNo: total.rollNo,
            name: total.name,
            ncCount: total.count,
            ncReason: total.reason || 'Coordinator CC NC',
          },
        ])
      )
      for (const rollNo of selectedNcRollNos) {
        const record = recordsByRoll.get(rollNo)
        const student = rosterByRoll.get(rollNo)
        const current = ncStudentMap.get(rollNo)
        ncStudentMap.set(rollNo, {
          rollNo,
          name: current?.name || record?.name || student?.name || rollNo,
          ncCount: Math.max(Number(current?.ncCount) || Number(record?.ncCount) || 0, 1),
          ncReason: current?.ncReason || record?.ncReason || 'Coordinator CC NC',
        })
      }
      const ncStudents = [...ncStudentMap.values()].sort((a, b) => a.rollNo.localeCompare(b.rollNo))

      const clock = clockNow()

      res.json({
        date,
        grade,
        section,
        label: `${grade === 'PU1' ? '11' : '12'}${section}`,
        teacher,
        cutoff: settings.busCutoff,
        routeCutoffs: settings.routeCutoffs || {},
        lateBuses,
        exit,
        entry,
        nc: {
          count: entryDoc?.ncCount ?? null,
          updatedInNe: Boolean(entryDoc?.updatedInNe),
          students: ncStudents,
        },
        attendance: { rows: attendance, summary: attendanceSummary },
        adminData: {
          rows: adminRows,
          rowCount: adminRows.length,
          announcedAt: entryDoc?.adminAnnouncedAt || null,
          announcedBy: entryDoc?.adminAnnouncedBy || null,
          announcedCount: entryDoc?.adminAnnouncedCount || 0,
          acknowledgedAt: entryDoc?.adminAcknowledgedAt || null,
          acknowledgedBy: entryDoc?.adminAcknowledgedBy || null,
          acknowledgedCount: entryDoc?.adminAcknowledgedCount || 0,
        },
        check: { submittedAt: entryDoc?.submittedAt || null },
        message: latestMessage
          ? {
              title: latestMessage.title,
              type: latestMessage.type,
              sentAt: latestMessage.sentAt,
              sentAtIst: istClock(latestMessage.createdAt),
              seenAt: latestMessage.seenAt,
              acknowledgedAt: latestMessage.acknowledgedAt,
              status: messageStatus(latestMessage, clock),
            }
          : null,
      })
    })
  )

  // Notes the class leader sent up to this teacher.
  router.get(
    '/teacher/notes',
    api(async (req, res) => {
      const { grade, section } = needSection(req.query)
      const date = req.query.date || todayIso()
      const notes = await LeaderNote.find({ date, grade, section })
        .sort({ createdAt: 1 })
        .lean()
      res.json({
        date,
        unread: notes.filter((note) => !note.readAt).length,
        notes: notes.map(noteRow),
      })
    })
  )

  router.post(
    '/teacher/notes/:id/read',
    api(async (req, res) => {
      const { grade, section } = needSection(req.body || {})
      if (!/^[0-9a-f]{24}$/i.test(req.params.id)) throw httpError(400, 'Unknown note.')

      const note = await LeaderNote.findOne({ _id: req.params.id, grade, section })
      if (!note) throw httpError(404, 'That note is not in this section.')
      if (!note.readAt) {
        note.readAt = nowClock()
        note.readBy = await teacherOf(grade, section)
        await note.save()
      }
      res.json({ ok: true, readAt: note.readAt, readBy: note.readBy })
    })
  )

  // Admin / coordinator broadcasts addressed to this section's class teacher.
  const noticeRow = (notice) => ({
    id: String(notice._id),
    title: notice.title,
    body: notice.body,
    type: notice.type,
    typeLabel: MESSAGE_TYPES[notice.type] || notice.type,
    target: notice.target,
    sender: notice.sender || 'Admin / Coordinator',
    sentAt: notice.sentAt,
    sentAtIst: istClock(notice.createdAt),
    readAt: notice.readAt || null,
    readBy: notice.readBy || null,
  })

  router.get(
    '/teacher/notices',
    api(async (req, res) => {
      const { grade, section } = needSection(req.query)
      const date = req.query.date || todayIso()
      const notices = await TeacherNotice.find({ date, grade, section })
        .sort({ createdAt: -1 })
        .lean()
      res.json({
        date,
        unread: notices.filter((notice) => !notice.readAt).length,
        notices: notices.map(noticeRow),
      })
    })
  )

  router.post(
    '/teacher/notices/:id/read',
    api(async (req, res) => {
      const { grade, section } = needSection(req.body || {})
      if (!/^[0-9a-f]{24}$/i.test(req.params.id)) throw httpError(400, 'Unknown message.')

      const notice = await TeacherNotice.findOne({ _id: req.params.id, grade, section })
      if (!notice) throw httpError(404, 'That message is not addressed to this section.')
      if (!notice.readAt) {
        notice.readAt = nowClock()
        notice.readBy = await teacherOf(grade, section)
        await notice.save()
      }
      res.json({ ok: true, readAt: notice.readAt, readBy: notice.readBy })
    })
  )

  const findTeacherRecord = async (req, extra = {}) => {
    const { grade, section, date } = req.body || {}
    needSection(req.body || {})
    const day = date || todayIso()
    const rollNo = String(req.params.rollNo).toUpperCase()
    const record = await DailyRecord.findOne({ date: day, grade, section, rollNo, ...extra }).lean()
    if (!record) throw httpError(404, 'That student has no matching record for today.')
    return { record, day, rollNo, grade, section }
  }

  router.post(
    '/teacher/exit/:rollNo/acknowledge',
    api(async (req, res) => {
      const { record, day, rollNo, grade, section } = await findTeacherRecord(req, {
        restrictionType: 'exit',
      })
      if (record.resolutionStatus === 'resolved') {
        throw httpError(400, 'This exit restriction is already resolved for today.')
      }
      const teacher = await teacherOf(grade, section)
      await DailyRecord.updateOne(
        { date: day, rollNo, restrictionType: 'exit' },
        {
          $set: {
            resolutionStatus: 'acknowledged',
            acknowledgedBy: teacher,
            acknowledgedAt: nowClock(),
          },
        }
      )
      await writeAudit(AuditLog, 'Exit acknowledged', `${rollNo} by ${teacher} (${section})`)
      res.json({ ok: true })
    })
  )

  router.post(
    '/teacher/exit/:rollNo/absent',
    api(async (req, res) => {
      const { day, rollNo } = await findTeacherRecord(req, { restrictionType: 'exit' })
      // The teacher sets the status from a dropdown; the reason is optional.
      const reason = String(req.body?.reason || '').trim() || 'Marked absent by the class teacher'

      await DailyRecord.updateOne(
        { date: day, rollNo, restrictionType: 'exit' },
        { $set: { resolutionStatus: 'absent', resolutionNote: reason, resolvedOn: null } }
      )
      await writeAudit(AuditLog, 'Exit marked absent', `${rollNo}: ${reason}`)
      res.json({ ok: true })
    })
  )

  router.post(
    '/teacher/exit/:rollNo/excuse',
    api(async (req, res) => {
      const { day, rollNo } = await findTeacherRecord(req, { restrictionType: 'exit' })
      // No approver is asked for on the sheet; the teacher is the approver.
      const approver = String(req.body?.approver || '').trim() || 'Class teacher'

      await DailyRecord.updateOne(
        { date: day, rollNo, restrictionType: 'exit' },
        {
          $set: {
            resolutionStatus: 'excused',
            excusedApprover: approver,
            restrictionEndDate: req.body?.endDate || null,
            resolutionNote: `Excused by ${approver}`,
            resolvedOn: null,
          },
        }
      )
      await writeAudit(AuditLog, 'Exit excused', `${rollNo}: ${approver}`)
      res.json({ ok: true })
    })
  )

  router.post(
    '/teacher/exit/:rollNo/resolve',
    api(async (req, res) => {
      const { day, rollNo } = await findTeacherRecord(req, { restrictionType: 'exit' })
      // The status is set straight from the sheet, so no note is required.
      const note = String(req.body?.note || '').trim() || 'Resolved by the class teacher'

      await DailyRecord.updateOne(
        { date: day, rollNo, restrictionType: 'exit' },
        { $set: { resolutionStatus: 'resolved', resolvedOn: day, resolutionNote: note } }
      )
      await writeAudit(AuditLog, 'Exit resolved', `${rollNo}: ${note}`)
      res.json({ ok: true })
    })
  )

  router.post(
    '/teacher/entry/:rollNo/submitted',
    api(async (req, res) => {
      const { record, day, rollNo } = await findTeacherRecord(req, { restrictionType: 'entry' })

      const cleared = Array.isArray(req.body?.cleared) ? req.body.cleared : []
      const current = record.pendingSubjects?.length
        ? record.pendingSubjects
        : (record.restrictionReason || '').split(',').map((item) => item.trim()).filter(Boolean)
      const remaining = current.filter((subject) => !cleared.includes(subject))

      await DailyRecord.updateOne(
        { date: day, rollNo, restrictionType: 'entry' },
        {
          $set: {
            pendingSubjects: remaining,
            restrictionReason: remaining.join(', ') || record.restrictionReason,
            resolutionStatus: remaining.length === 0 ? 'resolved' : 'pending',
            resolvedOn: remaining.length === 0 ? day : null,
            resolutionNote: remaining.length === 0 ? 'Submitted: all subjects cleared' : null,
          },
        }
      )
      await writeAudit(
        AuditLog,
        'Entry submitted',
        `${rollNo}: cleared ${cleared.join(', ') || 'none'}; ${remaining.length} subject(s) left`
      )
      res.json({ ok: true, remaining })
    })
  )

  router.post(
    '/teacher/entry/:rollNo/absent',
    api(async (req, res) => {
      const { day, rollNo } = await findTeacherRecord(req, { restrictionType: 'entry' })
      const note = String(req.body?.note || '').trim()
      await DailyRecord.updateOne(
        { date: day, rollNo, restrictionType: 'entry' },
        {
          $set: {
            resolutionStatus: 'absent',
            resolvedOn: null,
            resolutionNote: note || 'Student absent',
          },
        }
      )
      await writeAudit(AuditLog, 'Entry marked absent', `${rollNo}${note ? `: ${note}` : ''}`)
      res.json({ ok: true })
    })
  )

  router.post(
    '/teacher/entry/:rollNo/handover',
    api(async (req, res) => {
      const { day, rollNo } = await findTeacherRecord(req, { restrictionType: 'entry' })
      const note = String(req.body?.note || '').trim()
      await DailyRecord.updateOne(
        { date: day, rollNo, restrictionType: 'entry' },
        {
          $set: {
            handover: true,
            handoverAt: nowClock(),
            resolutionStatus: 'pending',
            resolutionNote: note || 'Handed over to administration',
          },
        }
      )
      await writeAudit(AuditLog, 'Handed over to admin', `${rollNo}${note ? `: ${note}` : ''}`)
      res.json({ ok: true })
    })
  )

  // An NC can be forgiven, by the class teacher or the coordinator: the
  // student's own count drops first, then the section's tracker follows it.
  const reduceStudentNc = async ({ date, grade, section, rollNo, count, resolveExit = true }) => {
    const amount = Math.floor(Number(count))
    if (!rollNo) throw httpError(400, 'Pick the student whose NC should be reduced.')
    if (!Number.isFinite(amount) || amount < 1) {
      throw httpError(400, 'Enter how many NCs to reduce.')
    }

    const [totals, held, sectionNc, entryDoc] = await Promise.all([
      outstandingNcs({ grade, section, upTo: date, rollNos: [rollNo] }),
      DailyRecord.find({ grade, section, rollNo, date: { $lte: date }, ncCount: { $gt: 0 } })
        .select('ncCount restrictionType restrictionReason')
        .sort({ date: -1 })
        .lean(),
      SectionNc ? SectionNc.findOne({ date, grade, section }).lean() : null,
      EntrySection.findOne({ date, grade, section }).lean(),
    ])

    const recordCount = Number(totals.get(rollNo)?.count) || 0
    const listed = (sectionNc?.students || []).some(
      (roll) => String(roll || '').trim().toUpperCase() === rollNo
    )
    // A student picked on the CC NC sheet carries one NC even when no
    // attendance row has one.
    const available = Math.max(recordCount, listed ? 1 : 0)
    if (available < 1) throw httpError(400, `${rollNo} has no NC on ${date} to reduce.`)
    if (amount > available) {
      throw httpError(400, `${rollNo} has only ${available} NC(s), so ${amount} cannot be reduced.`)
    }

    // The NCs still standing sit on the days they were given, so the newest
    // day gives way first and older history stays underneath.
    let left = Math.min(amount, recordCount)
    for (const record of held) {
      if (left <= 0) break
      const count = Number(record.ncCount) || 0
      const take = Math.min(count, left)
      const rest = count - take
      const updates = rest > 0
        ? { ncCount: rest, ncFlag: true }
        : { ncCount: 0, ncFlag: false, ncReason: null, ncAt: null }
      if (
        resolveExit &&
        rest === 0 &&
        record.restrictionType === 'exit' &&
        /nc/i.test(record.restrictionReason || '')
      ) {
        updates.resolutionStatus = 'resolved'
        updates.resolvedOn = date
        updates.resolutionNote = 'NCs reduced and cleared'
      }
      await DailyRecord.updateOne({ _id: record._id }, { $set: updates })
      left -= take
    }

    const remaining = available - amount
    // Nothing is left on the student, so the CC NC sheet stops listing them;
    // a listed student with a zero count would read as one NC on that screen.
    const fromList = remaining === 0 && listed
    if (sectionNc) {
      const patch = {}
      if (fromList) {
        patch.students = (sectionNc.students || []).filter(
          (roll) => String(roll || '').trim().toUpperCase() !== rollNo
        )
      }
      const sectionCount = Math.max(0, (Number(sectionNc.count) || 0) - amount)
      if (sectionCount !== (Number(sectionNc.count) || 0)) patch.count = sectionCount
      if (Object.keys(patch).length) {
        await SectionNc.updateOne({ date, grade, section }, { $set: patch })
      }
    }

    // The section's own figure follows the reduction and never goes below zero.
    if (entryDoc && entryDoc.ncCount !== null && entryDoc.ncCount !== undefined) {
      await EntrySection.updateOne(
        { date, grade, section },
        { $set: { ncCount: Math.max(0, (Number(entryDoc.ncCount) || 0) - amount) } }
      )
    }

    return { reduced: amount, remaining }
  }

  router.post(
    '/teacher/nc',
    api(async (req, res) => {
      const { grade, section } = needSection(req.body || {})
      const date = req.body?.date || todayIso()
      const count = Number(req.body?.count)
      if (!Number.isFinite(count) || count < 0) {
        throw httpError(400, 'Enter the NC count.')
      }

      await EntrySection.findOneAndUpdate(
        { date, grade, section },
        { $set: { ncCount: Math.round(count), updatedInNe: Boolean(req.body?.updatedInNe) } },
        { upsert: true, new: true, setDefaultsOnInsert: true }
      )
      await writeAudit(AuditLog, 'NC updated', `${grade}/${section}: ${Math.round(count)} NC`)
      res.json({ ok: true })
    })
  )

  // The class teacher can forgive an NC student by student from the tracker.
  router.post(
    '/teacher/nc/reduce',
    api(async (req, res) => {
      const { grade, section } = needSection(req.body || {})
      const date = req.body?.date || todayIso()
      const rollNo = String(req.body?.rollNo || '').trim().toUpperCase()
      const result = await reduceStudentNc({
        date,
        grade,
        section,
        rollNo,
        count: req.body?.count,
      })
      const teacher = await teacherOf(grade, section)
      await writeAudit(
        AuditLog,
        'NC reduced',
        `${rollNo}: ${result.reduced} NC(s), ${result.remaining} left for ${date} by ${teacher} (${section})`
      )
      res.json({ ok: true, rollNo, date, ...result })
    })
  )

  router.post(
    '/teacher/check/close',
    api(async (req, res) => {
      const { grade, section } = needSection(req.body || {})
      const date = req.body?.date || todayIso()
      const teacher = await teacherOf(grade, section)

      const [entryDoc, message] = await Promise.all([
        EntrySection.findOne({ date, grade, section }).lean(),
        LeaderMessage.findOne({ date, grade, section, sender: teacher }).lean(),
      ])

      if (entryDoc?.ncCount === null || entryDoc?.ncCount === undefined) {
        throw httpError(400, 'Enter the daily NC count before closing.')
      }
      if (!entryDoc?.updatedInNe) {
        throw httpError(400, 'Mark the NC count as updated in NE before closing.')
      }
      if (!message) {
        throw httpError(400, 'Send the class leader message before closing.')
      }

      const doc = await EntrySection.findOneAndUpdate(
        { date, grade, section },
        { $set: { submittedAt: nowClock() } },
        { upsert: true, new: true, setDefaultsOnInsert: true }
      )
      await writeAudit(AuditLog, 'Daily check closed', `${grade}/${section} at ${doc.submittedAt}`)
      res.json({ ok: true, submittedAt: doc.submittedAt })
    })
  )

  // ---- attendance, delayed-with-NC and the admin upload ------------------

  router.post(
    '/teacher/attendance/:rollNo',
    api(async (req, res) => {
      const { grade, section } = needSection(req.body || {})
      const date = req.body?.date || todayIso()
      const rollNo = String(req.params.rollNo).toUpperCase()
      const status = req.body?.status
      if (!['present', 'absent', 'late'].includes(status)) {
        throw httpError(400, 'Mark the student present, absent or late.')
      }

      await ensureToday()
      const record = await DailyRecord.findOne({ date, grade, section, rollNo }).lean()
      if (!record) throw httpError(404, 'That student is not in this section today.')

      const nc = Boolean(req.body?.nc)
      const ncReason = String(req.body?.ncReason || '').trim()
      if (nc && status !== 'late') {
        throw httpError(400, 'An NC can only be attached to a delayed arrival.')
      }
      if (nc && !ncReason) throw httpError(400, 'Give a short reason for the NC.')

      const rawNcCount = Number(req.body?.ncCount)
      const ncCount =
        nc && status === 'late'
          ? Number.isFinite(rawNcCount) && rawNcCount > 0
            ? Math.round(rawNcCount)
            : 1
          : 0
      const withNc = ncCount > 0
      await DailyRecord.updateOne(
        { date, rollNo },
        {
          $set: {
            attendance: status,
            ncFlag: withNc,
            ncCount,
            ncReason: withNc ? ncReason : null,
            ncAt: withNc ? nowClock() : null,
          },
        }
      )

      // An absent student did not serve their exit restriction either, so the
      // admin data sheet follows the attendance instead of asking again. A
      // restriction already resolved for the day is left as it is.
      let exitAbsent = false
      if (status === 'absent') {
        const exitRow = await DailyRecord.updateOne(
          {
            date,
            grade,
            section,
            rollNo,
            restrictionType: 'exit',
            resolutionStatus: { $ne: 'resolved' },
          },
          {
            $set: {
              resolutionStatus: 'absent',
              resolutionNote: 'Marked absent in attendance by the class teacher',
              resolvedOn: null,
            },
          }
        )
        exitAbsent = (exitRow.modifiedCount || 0) > 0
      }

      const teacher = await teacherOf(grade, section)
      await writeAudit(
        AuditLog,
        'Attendance marked',
        `${rollNo} ${status}${withNc ? ` with ${ncCount} NC(s): ${ncReason}` : ''} by ${teacher} (${section})`
      )
      res.json({ ok: true, rollNo, attendance: status, ncFlag: withNc, ncCount, exitAbsent })
    })
  )

  // Keep the teacher's upload count stable after an entry check is processed.
  const adminUploadRows = async (grade, section, date) =>
    DailyRecord.countDocuments({
      date,
      grade,
      section,
      restrictionType: { $in: ['exit', 'entry'] },
    })

  router.post(
    '/teacher/admin-data/announce',
    api(async (req, res) => {
      const { grade, section } = needSection(req.body || {})
      const date = req.body?.date || todayIso()
      const uploaded = await adminUploadRows(grade, section, date)
      if (uploaded === 0) {
        throw httpError(400, 'The admin has not uploaded anything for this section today.')
      }

      const teacher = await teacherOf(grade, section)
      const at = nowClock()
      await EntrySection.findOneAndUpdate(
        { date, grade, section },
        {
          $set: {
            adminAnnouncedAt: at,
            adminAnnouncedBy: teacher,
            adminAnnouncedCount: uploaded,
          },
        },
        { upsert: true, setDefaultsOnInsert: true }
      )
      await writeAudit(
        AuditLog,
        'Admin upload announced',
        `${grade}/${section}: ${uploaded} row(s) by ${teacher}`
      )
      res.json({ ok: true, announcedAt: at, announcedBy: teacher })
    })
  )

  router.post(
    '/teacher/admin-data/acknowledge',
    api(async (req, res) => {
      const { grade, section } = needSection(req.body || {})
      const date = req.body?.date || todayIso()
      const [doc, uploaded] = await Promise.all([
        EntrySection.findOne({ date, grade, section }).lean(),
        adminUploadRows(grade, section, date),
      ])
      if (uploaded === 0) {
        throw httpError(400, 'The admin has not uploaded anything for this section today.')
      }
      if (!doc?.adminAnnouncedAt || (doc.adminAnnouncedCount || 0) !== uploaded) {
        throw httpError(400, 'Announce the latest admin upload in class before acknowledging it.')
      }

      const teacher = await teacherOf(grade, section)
      const at = nowClock()
      await EntrySection.findOneAndUpdate(
        { date, grade, section },
        {
          $set: {
            adminAcknowledgedAt: at,
            adminAcknowledgedBy: teacher,
            adminAcknowledgedCount: uploaded,
          },
        },
        { upsert: true, setDefaultsOnInsert: true }
      )
      await writeAudit(AuditLog, 'Admin upload acknowledged', `${grade}/${section} by ${teacher}`)
      res.json({ ok: true, acknowledgedAt: at, acknowledgedBy: teacher })
    })
  )

  // One uploaded row ticked off by the class teacher, student by student.
  router.post(
    '/teacher/admin-data/row/acknowledge',
    api(async (req, res) => {
      const { grade, section } = needSection(req.body || {})
      const date = req.body?.date || todayIso()
      const rollNo = String(req.body?.rollNo || '')
        .trim()
        .toUpperCase()
      const type = req.body?.type === 'entry' ? 'entry' : 'exit'
      if (!rollNo) throw httpError(400, 'Choose the student to acknowledge.')

      const record = await DailyRecord.findOne({
        date,
        grade,
        section,
        rollNo,
        restrictionType: type,
      })
      if (!record) throw httpError(404, 'That uploaded row is no longer on today’s list.')

      const teacher = await teacherOf(grade, section)
      record.uploadAcknowledgedAt = nowClock()
      record.uploadAcknowledgedBy = teacher
      await record.save()

      await writeAudit(
        AuditLog,
        'Admin row acknowledged',
        `${grade}/${section}: ${rollNo} (${type}) by ${teacher}`
      )
      res.json({
        ok: true,
        rollNo,
        acknowledgedAt: record.uploadAcknowledgedAt,
        acknowledgedBy: teacher,
      })
    })
  )

  // ---- extra class report (admin and super admin) ------------------------

  // How often each student served the extra class their acknowledged exit
  // restriction put them on, over any date range and section.
  router.get(
    '/reports/extra-class',
    api(async (req, res) => {
      const to = String(req.query.to || todayIso())
      const from = String(req.query.from || to)
      const grade = ['PU1', 'PU2'].includes(req.query.grade) ? req.query.grade : null
      const section =
        req.query.section && req.query.section !== 'ALL' ? String(req.query.section) : null

      const match = {
        date: { $gte: from, $lte: to },
        restrictionType: 'exit',
        // The same population the extra class runs on: rows the class teacher
        // acknowledged, plus rows where the disciplinary desk already recorded
        // turnout (a later status change must not erase a served day).
        $or: [
          { resolutionStatus: 'acknowledged' },
          { extraClassStatus: { $in: ['attended', 'missed'] } },
        ],
      }
      if (grade) match.grade = grade
      if (section) match.section = section

      const rows = await DailyRecord.aggregate([
        { $match: match },
        { $sort: { date: 1 } },
        {
          $group: {
            _id: '$rollNo',
            name: { $last: '$name' },
            grade: { $last: '$grade' },
            section: { $last: '$section' },
            days: { $sum: 1 },
            served: {
              $sum: { $cond: [{ $eq: ['$extraClassStatus', 'attended'] }, 1, 0] },
            },
            missed: {
              $sum: { $cond: [{ $eq: ['$extraClassStatus', 'missed'] }, 1, 0] },
            },
            lastDate: { $max: '$date' },
          },
        },
        { $sort: { section: 1, name: 1 } },
      ])

      const items = rows.map((row) => ({
        rollNo: row._id,
        name: row.name,
        grade: row.grade,
        section: row.section,
        classLabel: classLabelOf(row.grade, row.section),
        days: row.days,
        served: row.served,
        missed: row.missed,
        notMarked: row.days - row.served - row.missed,
        lastDate: row.lastDate,
      }))

      const summary = items.reduce(
        (totals, row) => ({
          students: totals.students + 1,
          days: totals.days + row.days,
          served: totals.served + row.served,
          missed: totals.missed + row.missed,
          notMarked: totals.notMarked + row.notMarked,
          servedStudents: totals.servedStudents + (row.served > 0 ? 1 : 0),
        }),
        { students: 0, days: 0, served: 0, missed: 0, notMarked: 0, servedStudents: 0 }
      )

      res.json({ from, to, grade: grade || 'ALL', section: section || 'ALL', summary, rows: items })
    })
  )

  // ---- disciplinary desk: the after-school extra class -------------------

  // Students with an exit restriction the class teacher acknowledged sit the
  // extra class from 3:30 to 5:30; this desk records whether they turned up.
  const EXTRA_CLASS_WINDOW = { start: '15:30', end: '17:30' }

  const extraClassRow = (record) => ({
    rollNo: record.rollNo,
    name: record.name,
    grade: record.grade,
    section: record.section,
    classLabel: classLabelOf(record.grade, record.section),
    reason: record.restrictionReason || '',
    acknowledgedBy: record.acknowledgedBy || record.uploadAcknowledgedBy || null,
    acknowledgedAt: record.acknowledgedAt || record.uploadAcknowledgedAt || null,
    status: record.extraClassStatus || null,
    markedAt: record.extraClassMarkedAt || null,
    markedBy: record.extraClassMarkedBy || null,
    approvalId: record.extraClassApprovalId || null,
    ncReduced: record.extraClassNcReduced,
    approvalStatus: record.extraClassApprovalStatus || null,
    approvedAt: record.extraClassApprovedAt || null,
    approvedBy: record.extraClassApprovedBy || null,
  })

  router.get(
    '/disciplinary/extra-class',
    api(async (req, res) => {
      const date = req.query.date || todayIso()
      const records = await DailyRecord.find({
        date,
        restrictionType: 'exit',
        resolutionStatus: 'acknowledged',
      })
        .sort({ grade: 1, section: 1, rollNo: 1 })
        .lean()

      const ncRowsBySection = new Map()
      for (const record of records) {
        if (!isNcReason(record.restrictionReason)) continue
        const key = `${record.grade}:${record.section}`
        const group = ncRowsBySection.get(key) || []
        group.push(record)
        ncRowsBySection.set(key, group)
      }

      const ncCounts = new Map()
      await Promise.all(
        [...ncRowsBySection.entries()].map(async ([key, sectionRows]) => {
          const [grade, section] = key.split(':')
          const rollNos = sectionRows.map((record) => record.rollNo)
          const [totals, sectionNc] = await Promise.all([
            outstandingNcs({ grade, section, upTo: date, rollNos }),
            SectionNc
              ? SectionNc.findOne({ date, grade, section }).select('students').lean()
              : null,
          ])
          const listed = new Set(
            (sectionNc?.students || []).map((rollNo) => String(rollNo).trim().toUpperCase())
          )
          for (const rollNo of rollNos) {
            const count = Number(totals.get(rollNo)?.count) || 0
            ncCounts.set(
              `${key}:${rollNo}`,
              Math.max(count, listed.has(rollNo) ? 1 : 0)
            )
          }
        })
      )

      const rows = records.map((record) => ({
        ...extraClassRow(record),
        ncCount: isNcReason(record.restrictionReason)
          ? ncCounts.get(`${record.grade}:${record.section}:${record.rollNo}`) || 0
          : null,
      }))
      const attended = rows.filter((row) => row.status === 'attended').length
      const missed = rows.filter((row) => row.status === 'missed').length

      res.json({
        date,
        window: EXTRA_CLASS_WINDOW,
        rows,
        summary: {
          total: rows.length,
          attended,
          missed,
          pending: rows.length - attended - missed,
        },
      })
    })
  )

  router.post(
    '/disciplinary/extra-class/:rollNo',
    api(async (req, res) => {
      const date = req.body?.date || todayIso()
      const wanted = String(req.body?.status || '')
      if (!['attended', 'missed', 'clear'].includes(wanted)) {
        throw httpError(400, 'Mark the student as attended, missed, or clear the mark.')
      }

      const rollNo = String(req.params.rollNo || '').trim().toUpperCase()
      const record = await DailyRecord.findOne({
        date,
        rollNo,
        restrictionType: 'exit',
        resolutionStatus: 'acknowledged',
      })
      if (!record) {
        throw httpError(404, 'That student is not on the extra class list for this date.')
      }

      const by = req.user?.name || req.user?.email || 'Disciplinary In-Charge'
      if (wanted === 'clear') {
        record.extraClassStatus = null
        record.extraClassMarkedAt = null
        record.extraClassMarkedBy = null
      } else {
        record.extraClassStatus = wanted
        record.extraClassMarkedAt = nowClock()
        record.extraClassMarkedBy = by
      }
      if (wanted !== 'attended') {
        record.extraClassApprovalId = null
        record.extraClassNcReduced = null
        record.extraClassApprovalStatus = null
        record.extraClassApprovedAt = null
        record.extraClassApprovedBy = null
      }
      await record.save()

      await writeAudit(
        AuditLog,
        'Extra class turnout',
        `${record.rollNo} ${classLabelOf(record.grade, record.section)}: ${wanted} for ${date} by ${by}`
      )
      res.json({ ok: true, row: extraClassRow(record) })
    })
  )

  router.post(
    '/disciplinary/extra-class/:rollNo/approval',
    api(async (req, res) => {
      const date = req.body?.date || todayIso()
      const rollNo = String(req.params.rollNo || '').trim().toUpperCase()
      const rawId = req.body?.uniqueId
      if (!['string', 'number'].includes(typeof rawId) || !String(rawId).trim()) {
        throw httpError(400, 'Enter the unique ID.')
      }
      const approvalId = String(rawId).trim()
      if (approvalId.length > 100) throw httpError(400, 'Keep the unique ID under 100 characters.')

      const record = await DailyRecord.findOne({
        date,
        rollNo,
        restrictionType: 'exit',
        resolutionStatus: 'acknowledged',
        extraClassStatus: 'attended',
      })
      if (!record) {
        throw httpError(404, 'That student is not on the approval list for this date.')
      }
      if (isNcReason(record.restrictionReason) && req.body?.ncReducedConfirmed !== true) {
        throw httpError(400, 'Confirm that you have reduced the NC.')
      }

      const by = req.user?.name || req.user?.email || 'Disciplinary In-Charge'
      record.extraClassApprovalId = approvalId
      if (!isNcReason(record.restrictionReason)) record.extraClassNcReduced = null
      record.extraClassApprovedAt = nowClock()
      record.extraClassApprovedBy = by
      await record.save()

      await writeAudit(
        AuditLog,
        'Extra class approval submitted',
        `${record.rollNo} ${classLabelOf(record.grade, record.section)}: ID ${approvalId} for ${date} by ${by}`
      )
      res.json({ ok: true, row: extraClassRow(record) })
    })
  )

  router.post(
    '/disciplinary/extra-class/:rollNo/approval/status',
    api(async (req, res) => {
      const date = req.body?.date || todayIso()
      const rollNo = String(req.params.rollNo || '').trim().toUpperCase()
      const status = String(req.body?.status || '')
      if (status && !['acknowledged', 'absent', 'excused'].includes(status)) {
        throw httpError(400, 'Choose Acknowledged, Absent, or Excused.')
      }

      const record = await DailyRecord.findOne({
        date,
        rollNo,
        restrictionType: 'exit',
        resolutionStatus: 'acknowledged',
        extraClassStatus: 'attended',
      })
      if (!record) {
        throw httpError(404, 'That student is not on the approval list for this date.')
      }

      const by = req.user?.name || req.user?.email || 'Disciplinary In-Charge'
      record.extraClassApprovalStatus = status || null
      record.extraClassApprovedAt = status ? nowClock() : null
      record.extraClassApprovedBy = status ? by : null
      await record.save()

      await writeAudit(
        AuditLog,
        'Extra class approval status',
        `${record.rollNo} ${classLabelOf(record.grade, record.section)}: ${status || 'pending'} for ${date} by ${by}`
      )
      res.json({ ok: true, status: record.extraClassApprovalStatus })
    })
  )

  router.post(
    '/disciplinary/extra-class/:rollNo/approval/reduce-nc',
    api(async (req, res) => {
      const date = req.body?.date || todayIso()
      const rollNo = String(req.params.rollNo || '').trim().toUpperCase()
      const record = await DailyRecord.findOne({
        date,
        rollNo,
        restrictionType: 'exit',
        resolutionStatus: 'acknowledged',
        extraClassStatus: 'attended',
      })
      if (!record) {
        throw httpError(404, 'That student is not on the approval list for this date.')
      }
      if (!isNcReason(record.restrictionReason)) {
        throw httpError(400, 'NC reduction is only available for NC-related students.')
      }

      const result = await reduceStudentNc({
        date,
        grade: record.grade,
        section: record.section,
        rollNo,
        count: 1,
        resolveExit: false,
      })
      const by = req.user?.name || req.user?.email || 'Disciplinary In-Charge'
      await DailyRecord.updateOne({ _id: record._id }, { $set: { extraClassNcReduced: true } })
      await writeAudit(
        AuditLog,
        'Extra class NC reduced',
        `${rollNo} ${classLabelOf(record.grade, record.section)}: 1 NC reduced, ${result.remaining} left for ${date} by ${by}`
      )
      res.json({ ok: true, ncCount: result.remaining })
    })
  )

  router.post(
    '/teacher/message',
    api(async (req, res) => {
      const { grade, section } = needSection(req.body || {})
      const type = req.body?.type
      if (!['update', 'authorized-exit'].includes(type)) {
        throw httpError(400, 'Choose Update or Authorized Exit.')
      }

      const date = req.body?.date || todayIso()
      const message = await LeaderMessage.create({
        date,
        grade,
        section,
        title: MESSAGE_TYPES[type],
        type,
        target: 'Class Leader',
        fromRole: 'teacher',
        sender: await teacherOf(grade, section),
        body:
          type === 'authorized-exit'
            ? 'Authorized exit approval sent to the class leader. Collect the gate pass from the class teacher.'
            : 'Update from your class teacher.',
        sentAt: nowClock(),
        seenAt: null,
        acknowledgedAt: null,
      })
      await writeAudit(AuditLog, 'Class leader message', `${grade}/${section}: ${MESSAGE_TYPES[type]}`)
      res.status(201).json({ ok: true, sentAt: message.sentAt })
    })
  )

  // ---- transport in-charge -----------------------------------------------

  const TIME_PATTERN = /^([01]\d|2[0-3]):[0-5]\d$/

  const routeCutoffFor = (settings, route) =>
    settings.routeCutoffs?.[route] || settings.busCutoff || DEFAULT_BUS_CUTOFF

  // A route schedule saved for the whole route wins over the timetable on a
  // single day's bus log. An explicit empty string means the route has none.
  const routeScheduleFor = (settings, route, fallback = null) => {
    const schedules = settings.routeSchedules || {}
    return Object.prototype.hasOwnProperty.call(schedules, route)
      ? schedules[route]
      : fallback
  }

  // Students on a route absorb that route's late status, unless they were
  // unticked as absent riders.
  const applyRouteLate = async (date, route, late) => {
    await DailyRecord.updateMany(
      { date, busRoute: route, rider: { $ne: false } },
      { $set: { busLate: Boolean(late) } }
    )
  }

  // `lite` answers the sheets that only need the route's arrival and how many
  // of its riders were late (the data-entry bus log). The full student list is
  // a few hundred kilobytes, so those screens ask for counts only.
  const transportDay = async (date, { lite = false } = {}) => {
    const settings = await loadSettings(Settings)
    let logs = null
    const [loadedLogs, records, latestSchedules] = await Promise.all([
      BusLog.find({ date }).sort({ route: 1 }).lean(),
      lite
        ? DailyRecord.aggregate([
            { $match: { date, busRoute: { $ne: null }, rider: { $ne: false } } },
            { $group: { _id: '$busRoute', riders: { $sum: 1 } } },
          ])
        : DailyRecord.find({ date, busRoute: { $ne: null } })
            .select('rollNo name grade section busRoute busLate rider attendance')
            .lean(),
      // A day's log is created without a timetable, so the newest schedule
      // saved for a route is what the sheet shows until the route is edited.
      BusLog.aggregate([
        { $match: { scheduledTime: { $ne: null } } },
        { $sort: { date: -1 } },
        { $group: { _id: '$route', scheduledTime: { $first: '$scheduledTime' } } },
      ]),
    ])

    const storedSchedules = new Map(
      latestSchedules.map((row) => [String(row._id).toUpperCase(), row.scheduledTime])
    )

    const roster = new Map()
    const riderCounts = new Map()
    for (const record of records) {
      if (lite) {
        riderCounts.set(record._id, record.riders || 0)
        continue
      }
      if (!roster.has(record.busRoute)) roster.set(record.busRoute, [])
      roster.get(record.busRoute).push(record)
    }

    logs = loadedLogs
    // A route that gains its first riders after the day was materialised (a
    // new student, or a move from the route manager) still has to appear on
    // the desk, so its log row is created here rather than the next day.
    const riderRoutes = [...(lite ? riderCounts.keys() : roster.keys())]
    const logged = new Set(logs.map((log) => log.route))
    const unlogged = riderRoutes.filter((route) => !logged.has(route))
    if (unlogged.length) {
      await BusLog.bulkWrite(
        unlogged.map((route) => ({
          updateOne: {
            filter: { date, route },
            update: {
              $setOnInsert: {
                date,
                route,
                arrivalTime: null,
                scheduledTime: null,
                late: false,
                affectedStudents: lite
                  ? riderCounts.get(route) || 0
                  : (roster.get(route) || []).length,
              },
            },
            upsert: true,
          },
        })),
        { ordered: false }
      )
      logs = await BusLog.find({ date }).sort({ route: 1 }).lean()
    }

    const routes = logs.map((log) => {
      const cutoff = routeCutoffFor(settings, log.route)
      const cutoffMin = toMinutes(cutoff)
      const arrivalMin = toMinutes(log.arrivalTime)
      const overridden = log.overrideLate === true || log.overrideLate === false
      const late = overridden ? log.overrideLate : arrivalMin !== null && arrivalMin > cutoffMin
      const status = overridden ? (late ? 'late' : 'on-time') : arrivalMin === null ? 'not-arrived' : late ? 'late' : 'on-time'

      const students = (roster.get(log.route) || [])
        .slice()
        .sort((a, b) => a.rollNo.localeCompare(b.rollNo))
        .map((student) => ({
          rollNo: student.rollNo,
          name: student.name,
          section: `${student.grade === 'PU1' ? '11' : '12'}${student.section}`,
          rider: student.rider !== false,
          // Late comes from the route arrival against the live cut-off, so a
          // student is never flagged from an outdated stored value.
          busLate: Boolean(late) && student.rider !== false,
        }))

      const riders = lite
        ? riderCounts.get(log.route) || 0
        : students.filter((student) => student.rider).length

      return {
        route: log.route,
        scheduledTime:
          routeScheduleFor(
            settings,
            log.route,
            storedSchedules.get(log.route) || log.scheduledTime
          ) || null,
        arrivalTime: log.arrivalTime || null,
        cutoff,
        status,
        late: Boolean(late),
        minutesLate: arrivalMin === null ? null : Math.max(0, arrivalMin - cutoffMin),
        override:
          overridden
            ? { late, reason: log.overrideReason, at: log.overrideAt }
            : null,
        students,
        riders,
        studentsLate: lite ? (late ? riders : 0) : students.filter((student) => student.busLate).length,
      }
    })
      .sort((a, b) => byRoute(a.route, b.route))

    return {
      date,
      cutoffs: { default: settings.busCutoff, overrides: settings.routeCutoffs || {} },
      summary: {
        notArrived: routes.filter((route) => route.status === 'not-arrived').length,
        onTime: routes.filter((route) => route.status === 'on-time').length,
        late: routes.filter((route) => route.status === 'late').length,
      },
      routes,
    }
  }

  // The route-management sheet lists every route known to the roster or the
  // bus logs, not just the routes that happen to have a log today. It reuses
  // Student.busRoute, BusLog and the shared Settings document.
  router.get(
    '/transport/routes',
    api(async (req, res) => {
      const settings = await loadSettings(Settings)
      const [studentRoutes, logRoutes, countRows, latestSchedules] = await Promise.all([
        Student.distinct('busRoute', { busRoute: { $ne: null } }),
        BusLog.distinct('route'),
        Student.aggregate([
          { $match: { busRoute: { $ne: null } } },
          { $group: { _id: '$busRoute', count: { $sum: 1 } } },
        ]),
        BusLog.aggregate([
          { $match: { scheduledTime: { $ne: null } } },
          { $sort: { date: -1 } },
          { $group: { _id: '$route', scheduledTime: { $first: '$scheduledTime' } } },
        ]),
      ])

      const names = [
        ...new Set(
          [...studentRoutes, ...logRoutes]
            .filter(Boolean)
            .map((route) => String(route).toUpperCase())
        ),
      ].sort(byRoute)

      const riders = new Map(
        countRows.map((row) => [String(row._id).toUpperCase(), row.count])
      )
      const storedSchedules = new Map(
        latestSchedules.map((row) => [String(row._id).toUpperCase(), row.scheduledTime])
      )

      res.json({
        date: todayIso(),
        defaultCutoff: settings.busCutoff,
        routes: names.map((route) => ({
          route,
          scheduledTime:
            routeScheduleFor(settings, route, storedSchedules.get(route) || null) || null,
          cutoff: routeCutoffFor(settings, route),
          cutoffOverride: Boolean(settings.routeCutoffs?.[route]),
          students: riders.get(route) || 0,
        })),
      })
    })
  )

  // Update the route timetable and its late cut-off. The timetable lives on
  // the shared settings document so it survives across days; the matching
  // day's bus log is kept in step for screens that read the log directly.
  router.put(
    '/transport/routes/:route',
    api(async (req, res) => {
      const route = String(req.params.route || '').trim().toUpperCase()
      if (!route) throw httpError(400, 'Choose a route to update.')

      const body = req.body || {}
      const hasSchedule = Object.prototype.hasOwnProperty.call(body, 'scheduledTime')
      const hasCutoff = Object.prototype.hasOwnProperty.call(body, 'cutoff')
      if (!hasSchedule && !hasCutoff) {
        throw httpError(400, 'Change the scheduled time or the cut-off first.')
      }

      const scheduled = hasSchedule ? String(body.scheduledTime || '').trim() : ''
      const cutoff = hasCutoff ? String(body.cutoff || '').trim() : ''
      if (hasSchedule && scheduled && !TIME_PATTERN.test(scheduled)) {
        throw httpError(400, 'Use a scheduled time like 08:05.')
      }
      if (hasCutoff && cutoff && !TIME_PATTERN.test(cutoff)) {
        throw httpError(400, 'Use a cut-off time like 08:22.')
      }

      const known = await Promise.all([
        Student.exists({ busRoute: route }),
        BusLog.exists({ route }),
      ])
      if (!known.some(Boolean)) throw httpError(404, 'That route is not on record.')

      const settings = await loadSettings(Settings)
      const nextSchedules = { ...(settings.routeSchedules || {}) }
      const nextCutoffs = { ...(settings.routeCutoffs || {}) }

      if (hasSchedule) nextSchedules[route] = scheduled
      if (hasCutoff) {
        // The default cut-off is not an override, so clearing it or setting it
        // to the default keeps the shared default in charge.
        if (cutoff && cutoff !== settings.busCutoff) nextCutoffs[route] = cutoff
        else delete nextCutoffs[route]
      }

      await Settings.findOneAndUpdate(
        { key: 'main' },
        { $set: { routeSchedules: nextSchedules, routeCutoffs: nextCutoffs } },
        { upsert: true, new: true, setDefaultsOnInsert: true }
      )

      const rawDate = String(body.date || '').trim()
      if (rawDate && !/^\d{4}-\d{2}-\d{2}$/.test(rawDate)) {
        throw httpError(400, 'Use a date like 2026-11-19.')
      }
      const day = rawDate || todayIso()
      const log = await BusLog.findOne({ date: day, route }).lean()
      const effectiveCutoff = nextCutoffs[route] || settings.busCutoff

      if (log) {
        const logPatch = {}
        if (hasSchedule) logPatch.scheduledTime = scheduled || null

        if (hasCutoff) {
          const override = typeof log.overrideLate === 'boolean'
          if (!override) {
            const late = Boolean(
              log.arrivalTime && toMinutes(log.arrivalTime) > toMinutes(effectiveCutoff)
            )
            logPatch.late = late
            await BusLog.updateOne({ _id: log._id }, { $set: logPatch })
            await applyRouteLate(day, route, late)
          } else if (Object.keys(logPatch).length > 0) {
            await BusLog.updateOne({ _id: log._id }, { $set: logPatch })
          }
        } else if (Object.keys(logPatch).length > 0) {
          await BusLog.updateOne({ _id: log._id }, { $set: logPatch })
        }
      }

      const savedSchedule = routeScheduleFor(
        { ...settings, routeSchedules: nextSchedules },
        route,
        log?.scheduledTime || null
      )
      const details = []
      if (hasSchedule) details.push(`timetable ${scheduled || 'cleared'}`)
      if (hasCutoff) {
        details.push(
          `cut-off ${effectiveCutoff}${nextCutoffs[route] ? '' : ' (default)'}`
        )
      }
      await writeAudit(AuditLog, 'Bus route updated', `${route}: ${details.join(', ')}`)

      res.json({
        ok: true,
        date: day,
        route: {
          route,
          scheduledTime: savedSchedule || null,
          cutoff: effectiveCutoff,
          cutoffOverride: Boolean(nextCutoffs[route]),
        },
      })
    })
  )

  router.get(
    '/transport/today',
    api(async (req, res) => {
      await ensureToday()
      res.json(
        await transportDay(req.query.date || todayIso(), { lite: req.query.lite === '1' })
      )
    })
  )

  // The route manager edits the students already assigned to one route. The
  // roster stays in Student.busRoute; this view just lists it for the editor.
  router.get(
    '/transport/routes/:route/students',
    api(async (req, res) => {
      const route = String(req.params.route || '').trim().toUpperCase()
      const known = await Promise.all([
        Student.exists({ busRoute: route }),
        BusLog.exists({ route }),
      ])
      if (!known.some(Boolean)) throw httpError(404, 'That route is not on record.')

      const students = await Student.find({ busRoute: route })
        .select('rollNo name grade section busRoute')
        .sort({ rollNo: 1 })
        .lean()

      res.json({
        route,
        students: students.map((student) => ({
          rollNo: student.rollNo,
          name: student.name,
          section: classLabelOf(student.grade, student.section),
          busRoute: student.busRoute,
        })),
      })
    })
  )

  // Move one student to another bus route. The daily rows follow the roster
  // so counts and late status on every screen change with the new route.
  router.put(
    '/transport/routes/:route/students/:rollNo',
    api(async (req, res) => {
      const fromRoute = String(req.params.route || '').trim().toUpperCase()
      const rollNo = String(req.params.rollNo || '').trim().toUpperCase()
      const targetRoute = req.body?.route
        ? String(req.body.route).trim().toUpperCase()
        : null

      const student = await Student.findOne({ rollNo, busRoute: fromRoute })
      if (!student) throw httpError(404, 'That student is not assigned to this route.')
      if (targetRoute === fromRoute) {
        res.json({ ok: true, route: targetRoute, student })
        return
      }

      if (targetRoute) {
        const known = await Promise.all([
          Student.exists({ busRoute: targetRoute }),
          BusLog.exists({ route: targetRoute }),
        ])
        if (!known.some(Boolean)) throw httpError(404, 'That route is not on record.')
      }

      student.busRoute = targetRoute
      await student.save()

      // Only the day being worked on follows the new route: rewriting every
      // past row would move the student's late history to a route they never
      // rode and clear it. Today's late flag comes from the new route's log.
      await DailyRecord.updateMany(
        { rollNo, date: { $gte: todayIso() } },
        { $set: { busRoute: targetRoute } }
      )
      if (targetRoute) await syncRouteLogs(todayIso(), [targetRoute])

      await writeAudit(
        AuditLog,
        'Student bus route reassigned',
        `${rollNo}: ${fromRoute} → ${targetRoute || 'No route'}`
      )

      res.json({ ok: true, fromRoute, route: targetRoute, student })
    })
  )

  // The route manager also adds a student to a route: a new name that is not
  // on the master roster yet gets a roll number, a class and the route it was
  // added from, and the day's row so every screen counts it straight away.
  router.post(
    '/transport/routes/:route/students',
    api(async (req, res) => {
      const route = String(req.params.route || '').trim().toUpperCase()
      const known = await Promise.all([
        Student.exists({ busRoute: route }),
        BusLog.exists({ route }),
      ])
      if (!known.some(Boolean)) throw httpError(404, 'That route is not on record.')

      const { rollNo, name, grade, section } = req.body || {}
      if (!rollNo || !name || !grade || !section) {
        throw httpError(400, 'Roll number, name, grade and section are required.')
      }
      const normRoll = String(rollNo).trim().toUpperCase()
      const normGrade = String(grade).toUpperCase() === 'PU2' ? 'PU2' : 'PU1'
      const normSection = String(section).trim().toUpperCase()
      if (!/^[A-Z0-9_-]{2,20}$/.test(normRoll)) {
        throw httpError(400, 'Use a roll number like 11A01.')
      }
      if (!/^[A-Z]{1,2}$/.test(normSection)) throw httpError(400, 'Pick the class section.')
      const clearName = String(name).trim().slice(0, 80)
      if (clearName.length < 2) throw httpError(400, 'Enter the student name.')

      const exists = await Student.findOne({ rollNo: normRoll })
      if (exists) {
        if (exists.busRoute) {
          throw httpError(
            400,
            `${normRoll} is already on the roster as ${exists.name}. Rename that student instead.`
          )
        }
        // The desk can take a student off every route, so the add form is also
        // how that student is put back on one; the roster name and class stay.
        exists.busRoute = route
        await exists.save()
        const day = todayIso()
        await DailyRecord.updateMany(
          { rollNo: normRoll, date: { $gte: day } },
          { $set: { busRoute: route } }
        )
        await syncRouteLogs(day, [route])
        await writeAudit(
          AuditLog,
          'Student added to bus route',
          `${normRoll}: ${exists.name} → ${route} (was off every route)`
        )
        res.json({
          ok: true,
          student: {
            rollNo: exists.rollNo,
            name: exists.name,
            section: classLabelOf(exists.grade, exists.section),
            busRoute: exists.busRoute,
          },
        })
        return
      }

      const student = await Student.create({
        rollNo: normRoll,
        name: clearName,
        grade: normGrade,
        section: normSection,
        busRoute: route,
      })

      const day = todayIso()
      await DailyRecord.updateOne(
        { date: day, rollNo: normRoll },
        {
          $setOnInsert: {
            date: day,
            student: student._id,
            rollNo: student.rollNo,
            name: student.name,
            grade: student.grade,
            section: student.section,
            attendance: 'present',
            busRoute: route,
            busLate: false,
            rider: true,
          },
        },
        { upsert: true }
      )
      await syncRouteLogs(day, [route])

      await writeAudit(
        AuditLog,
        'Student added to bus route',
        `${normRoll}: ${student.name} (${normGrade}/${normSection}) → ${route}`
      )

      res.status(201).json({
        ok: true,
        student: {
          rollNo: student.rollNo,
          name: student.name,
          section: classLabelOf(student.grade, student.section),
          busRoute: student.busRoute,
        },
      })
    })
  )

  // Renaming a student from the route manager keeps the roster and every daily
  // row in step, so attendance, transport and gate screens show one name.
  router.put(
    '/transport/students/:rollNo',
    api(async (req, res) => {
      const rollNo = String(req.params.rollNo || '').trim().toUpperCase()
      const name = String(req.body?.name || '').trim().slice(0, 80)
      if (name.length < 2) throw httpError(400, 'Enter the student name.')

      const student = await Student.findOne({ rollNo })
      if (!student) throw httpError(404, 'That student is not on the master roster.')

      const before = student.name
      if (before !== name) {
        student.name = name
        await student.save()
        await DailyRecord.updateMany({ rollNo }, { $set: { name } })
        await writeAudit(AuditLog, 'Student renamed', `${rollNo}: ${before} → ${name}`)
      }

      res.json({
        ok: true,
        student: {
          rollNo: student.rollNo,
          name: student.name,
          section: classLabelOf(student.grade, student.section),
          busRoute: student.busRoute,
        },
      })
    })
  )

  // A bus route changed on the admin desk has to reach the transport log and
  // the day's rows straight away, or the new route has no arrival row and the
  // teacher, leader and gate screens never show those students as late.
  const syncRouteLogs = async (day, routes) => {
    const wanted = [...new Set((routes || []).filter(Boolean).map((route) => String(route).toUpperCase()))]
    if (wanted.length === 0) return

    const existing = await BusLog.find({ date: day, route: { $in: wanted } }).lean()
    const logged = new Set(existing.map((log) => log.route))
    const missing = wanted.filter((route) => !logged.has(route))
    if (missing.length) {
      await BusLog.bulkWrite(
        missing.map((route) => ({
          updateOne: {
            filter: { date: day, route },
            update: {
              $setOnInsert: {
                date: day,
                route,
                arrivalTime: null,
                late: false,
                affectedStudents: 0,
              },
            },
            upsert: true,
          },
        })),
        { ordered: false }
      )
    }

    const settings = await loadSettings(Settings)
    const logs = await BusLog.find({ date: day, route: { $in: wanted } }).lean()
    await Promise.all(
      logs.map((log) => {
        // A route with its own cut-off decides on that cut-off, not the default.
        const cutoff = toMinutes(routeCutoffFor(settings, log.route))
        const late =
          typeof log.overrideLate === 'boolean'
            ? log.overrideLate
            : Boolean(log.arrivalTime && toMinutes(log.arrivalTime) > cutoff)
        return DailyRecord.updateMany(
          { date: day, busRoute: log.route, rider: { $ne: false } },
          { $set: { busLate: late } }
        )
      })
    )
  }

  const logArrival = async (route, date, time) => {
    const settings = await loadSettings(Settings)
    const cutoff = routeCutoffFor(settings, route)
    const late = toMinutes(time) > toMinutes(cutoff)

    const log = await BusLog.findOneAndUpdate(
      { date, route },
      { $set: { arrivalTime: time, late, markedAt: nowClock() } },
      { new: true, upsert: true, setDefaultsOnInsert: true }
    )
    await applyRouteLate(date, route, late)
    return { log, late, cutoff }
  }

  router.post(
    '/transport/routes/:route/arrive',
    api(async (req, res) => {
      const route = String(req.params.route).toUpperCase()
      const date = req.body?.date || todayIso()
      const time = req.body?.time || nowClock()
      if (!TIME_PATTERN.test(time)) throw httpError(400, 'Use a time like 09:05.')

      const { late, cutoff } = await logArrival(route, date, time)
      await writeAudit(AuditLog, 'Bus arrival logged', `${route} at ${time}: ${late ? 'late' : 'on time'} (cut-off ${cutoff})`)
      res.json({ ok: true, arrivalTime: time, late, cutoff })
    })
  )

  router.post(
    '/transport/routes/:route/time',
    api(async (req, res) => {
      const route = String(req.params.route).toUpperCase()
      const date = req.body?.date || todayIso()
      const time = String(req.body?.time || '')
      if (!TIME_PATTERN.test(time)) throw httpError(400, 'Use a time like 09:05.')

      const existing = await BusLog.findOne({ date, route }).lean()
      if (!existing?.arrivalTime) {
        throw httpError(400, 'Log the arrival first, then edit the time.')
      }

      const { late } = await logArrival(route, date, time)
      await writeAudit(AuditLog, 'Arrival time edited', `${route} ${existing.arrivalTime} → ${time}`)
      res.json({ ok: true, arrivalTime: time, late })
    })
  )

  router.post(
    '/transport/routes/:route/override',
    api(async (req, res) => {
      const route = String(req.params.route).toUpperCase()
      const date = req.body?.date || todayIso()
      const reason = String(req.body?.reason || '').trim()
      if (!reason) throw httpError(400, 'A reason is required for a manual status override.')
      if (typeof req.body?.late !== 'boolean') throw httpError(400, 'Choose Late or On time.')

      const late = req.body.late
      await BusLog.findOneAndUpdate(
        { date, route },
        { $set: { overrideLate: late, overrideReason: reason, overrideAt: nowClock() } },
        { upsert: true, setDefaultsOnInsert: true }
      )
      await applyRouteLate(date, route, late)
      await writeAudit(
        AuditLog,
        'Route status overridden',
        `${route} → ${late ? 'Late' : 'On time'}: ${reason}`
      )
      res.json({ ok: true, late })
    })
  )

  router.post(
    '/transport/routes/:route/students/:rollNo',
    api(async (req, res) => {
      const route = String(req.params.route).toUpperCase()
      const rollNo = String(req.params.rollNo).toUpperCase()
      const date = req.body?.date || todayIso()
      const riding = Boolean(req.body?.riding)

      const record = await DailyRecord.findOne({ date, rollNo, busRoute: route })
      if (!record) throw httpError(404, 'That student is not on this route today.')

      const log = await BusLog.findOne({ date, route }).lean()
      // A manual override wins over the computed lateness.
      const effectiveLate =
        log?.overrideLate === true || log?.overrideLate === false
          ? log.overrideLate
          : Boolean(log?.late)

      record.rider = riding
      record.busLate = riding ? effectiveLate : false
      await record.save()

      res.json({ ok: true, rider: record.rider, busLate: record.busLate })
    })
  )

  // ---- module tabs -------------------------------------------------------

  router.get(
    '/handovers',
    api(async (req, res) => {
      await ensureToday()
      const date = req.query.date || todayIso()
      const rows = await DailyRecord.find({ date, handover: true })
        .sort({ handoverAt: 1, rollNo: 1 })
        .select('-_id rollNo name grade section restrictionReason handoverAt handoverOutcome resolutionStatus')
        .lean()
      res.json({ date, nowMinutes: clockNow(), rows })
    })
  )

  router.post(
    '/handovers/:rollNo/outcome',
    api(async (req, res) => {
      const { outcome, date } = req.body || {}
      const chosen = HANDOVER_OUTCOMES[outcome]
      if (!chosen) throw httpError(400, 'Unknown outcome.')

      const day = date || todayIso()
      const rollNo = String(req.params.rollNo).toUpperCase()
      const record = await DailyRecord.findOneAndUpdate(
        { date: day, rollNo },
        {
          $set: {
            handover: false,
            handoverOutcome: outcome,
            resolutionStatus: chosen.status,
            resolutionNote: chosen.label,
            resolvedOn: chosen.status === 'resolved' ? day : null,
          },
        },
        { new: true }
      ).lean()

      if (!record) throw httpError(404, 'That hand-over entry no longer exists.')
      await writeAudit(AuditLog, 'Hand-over outcome', `${rollNo}: ${chosen.label}`)
      res.json({ date: day, record })
    })
  )

  router.get(
    '/restrictions/exit',
    api(async (req, res) => {
      await ensureToday()
      const date = req.query.date || todayIso()
      const filter = { date, restrictionType: 'exit' }
      if (req.query.status && req.query.status !== 'ALL') {
        filter.resolutionStatus = req.query.status
      }

      const rows = await DailyRecord.find(filter)
        .sort({ section: 1, rollNo: 1 })
        .limit(400)
        .select(
          '-_id rollNo name grade section restrictionReason resolutionStatus ' +
            'restrictionEndDate restrictionUntilResolved resolutionNote excusedApprover'
        )
        .lean()

      const repeat = await DailyRecord.aggregate([
        {
          $match: {
            rollNo: { $in: rows.map((row) => row.rollNo) },
            restrictionType: 'exit',
            resolutionStatus: 'resolved',
          },
        },
        { $group: { _id: '$rollNo', count: { $sum: 1 } } },
      ])
      const repeatMap = new Map(repeat.map((row) => [row._id, row.count]))

      res.json({
        date,
        rows: rows.map((row) => ({
          ...row,
          repeatResolutions: repeatMap.get(row.rollNo) || 0,
        })),
      })
    })
  )

  router.post(
    '/restrictions/exit/:rollNo/resolve',
    api(async (req, res) => {
      const { note, date } = req.body || {}
      if (!note || !String(note).trim()) {
        throw httpError(400, 'A resolution note is required.')
      }

      const day = date || todayIso()
      const rollNo = String(req.params.rollNo).toUpperCase()
      const current = await DailyRecord.findOne({
        date: day,
        rollNo,
        restrictionType: 'exit',
      }).lean()
      if (!current) throw httpError(404, 'No exit restriction found for that student.')
      if (current.resolutionStatus === 'resolved') {
        throw httpError(400, 'This exit restriction is already resolved.')
      }

      const record = await DailyRecord.findOneAndUpdate(
        { date: day, rollNo, restrictionType: 'exit' },
        {
          $set: {
            resolutionStatus: 'resolved',
            resolvedOn: day,
            resolutionNote: String(note).trim(),
          },
        },
        { new: true }
      ).lean()

      if (!record) throw httpError(404, 'No exit restriction found for that student.')
      await writeAudit(AuditLog, 'Exit restriction resolved', `${rollNo}: ${String(note).trim()}`)
      res.json({ date: day, record })
    })
  )

  router.post(
    '/restrictions/exit/:rollNo/excuse',
    api(async (req, res) => {
      const { approver, endDate, date } = req.body || {}
      if (!approver || !String(approver).trim()) throw httpError(400, 'Approver is required.')
      if (!endDate) throw httpError(400, 'An end date is required.')

      const day = date || todayIso()
      const rollNo = String(req.params.rollNo).toUpperCase()
      const current = await DailyRecord.findOne({
        date: day,
        rollNo,
        restrictionType: 'exit',
      }).lean()
      if (!current) throw httpError(404, 'No exit restriction found for that student.')
      if (current.resolutionStatus === 'resolved') {
        throw httpError(400, 'This exit restriction is already resolved.')
      }

      const record = await DailyRecord.findOneAndUpdate(
        { date: day, rollNo, restrictionType: 'exit' },
        {
          $set: {
            resolutionStatus: 'excused',
            excusedApprover: String(approver).trim(),
            restrictionEndDate: endDate,
            resolutionNote: `Excused by ${String(approver).trim()}`,
            resolvedOn: null,
          },
        },
        { new: true }
      ).lean()

      if (!record) throw httpError(404, 'No exit restriction found for that student.')
      await writeAudit(
        AuditLog,
        'Exit restriction excused',
        `${rollNo}: ${String(approver).trim()} until ${endDate}`
      )
      res.json({ date: day, record })
    })
  )

  router.get(
    '/buses',
    api(async (req, res) => {
      await ensureToday()
      const date = req.query.date || todayIso()
      // Reuse the transport view so manual overrides and rider flags agree with
      // what the transport in-charge sees.
      const day = await transportDay(date)
      const rows = day.routes.map((route) => ({
        route: route.route,
        arrivalTime: route.arrivalTime,
        status: route.status,
        studentsOnRoute: route.riders,
        lateStudents: route.late ? route.riders : 0,
        override: route.override,
      }))

      res.json({ date, summary: day.summary, rows })
    })
  )

  router.post(
    '/buses/:route/convert',
    api(async (req, res) => {
      const day = req.body?.date || todayIso()
      const route = String(req.params.route).toUpperCase()

      const bus = await BusLog.findOne({ date: day, route }).lean()
      if (!bus) throw httpError(404, 'That route has no log for this date.')

      const settings = await loadSettings(Settings)
      const cutoff = routeCutoffFor(settings, route)
      const cutoffMin = toMinutes(cutoff)
      const arrivalMin = toMinutes(bus.arrivalTime)
      const overridden = bus.overrideLate === true || bus.overrideLate === false
      const late = overridden ? bus.overrideLate : arrivalMin !== null && arrivalMin > cutoffMin
      if (!late) {
        throw httpError(400, `That route is not late against the ${cutoff} cut-off.`)
      }

      // Select by route and rider, not the stored flag, so routes that became
      // late when the cut-off moved to 08:22 can still be converted.
      const lateStudents = await DailyRecord.find({
        date: day,
        busRoute: route,
        rider: { $ne: false },
      })
        .select('rollNo restrictionType')
        .lean()
      if (lateStudents.length === 0) throw httpError(400, 'No late students on this route.')

      // A student only carries one restriction per day. Converting a route
      // must never silently wipe an entry restriction (and its pending
      // subjects), so those students are reported as skipped instead.
      const convertible = lateStudents.filter((record) => record.restrictionType !== 'entry')
      const skipped = lateStudents.length - convertible.length
      if (convertible.length === 0) {
        throw httpError(
          400,
          'Every late student on this route already has an entry restriction; nothing to convert.'
        )
      }

      const reason = settings.exitReasons.includes('Late to college')
        ? 'Late to college'
        : settings.exitReasons[0]

      await DailyRecord.updateMany(
        {
          date: day,
          busRoute: route,
          rider: { $ne: false },
          restrictionType: { $ne: 'entry' },
        },
        {
          $set: {
            restrictionType: 'exit',
            restrictionReason: reason,
            resolutionStatus: 'pending',
            restrictionUntilResolved: true,
            restrictionEndDate: null,
            resolvedOn: null,
          },
        }
      )

      await writeAudit(
        AuditLog,
        'Bus late converted',
        `${route}: ${convertible.length} exit restriction(s), ${skipped} skipped (entry), reason ${reason}`
      )
      res.json({
        date: day,
        route,
        created: convertible.length,
        skipped,
        reason,
      })
    })
  )

  router.get(
    '/settings',
    api(async (req, res) => {
      res.json(await loadSettings(Settings))
    })
  )

  router.put(
    '/settings',
    api(async (req, res) => {
      const body = req.body || {}
      const patch = { key: 'main' }

      if (Array.isArray(body.exitReasons)) {
        const reasons = body.exitReasons.map((item) => String(item).trim()).filter(Boolean)
        if (reasons.length === 0) throw httpError(400, 'Keep at least one exit reason.')
        patch.exitReasons = reasons
      }
      if (Array.isArray(body.entrySubjects)) {
        const subjects = body.entrySubjects.map((item) => String(item).trim()).filter(Boolean)
        if (subjects.length === 0) throw httpError(400, 'Keep at least one subject.')
        patch.entrySubjects = subjects
      }
      if (body.busCutoff) patch.busCutoff = String(body.busCutoff)
      if (body.routeCutoffs && typeof body.routeCutoffs === 'object') {
        patch.routeCutoffs = Object.fromEntries(
          Object.entries(body.routeCutoffs)
            .filter(([, time]) => Boolean(time))
            .map(([route, time]) => [String(route).toUpperCase(), String(time)])
        )
      }

      const doc = await Settings.findOneAndUpdate(
        { key: 'main' },
        { $set: patch },
        { upsert: true, new: true, setDefaultsOnInsert: true }
      ).lean()

      await writeAudit(
        AuditLog,
        'Settings updated',
        `cutoff ${doc.busCutoff} · ${doc.exitReasons.length} reasons · ` +
          `${Object.keys(patch.routeCutoffs || doc.routeCutoffs || {}).length} route overrides`
      )

      res.json(await loadSettings(Settings))
    })
  )

  router.get(
    '/audit',
    api(async (req, res) => {
      const limit = Math.min(Number(req.query.limit) || 40, 200)
      const rows = await AuditLog.find().sort({ at: -1 }).limit(limit).lean()
      res.json({
        rows: rows.map((row) => ({
          at: row.at,
          actor: row.actor,
          action: row.action,
          detail: row.detail,
        })),
      })
    })
  )

  router.get(
    '/records',
    api(async (req, res) => {
      await ensureToday()
      const match = scope(req.query, todayIso())
      const rows = await DailyRecord.find(match)
        .sort({ section: 1, rollNo: 1 })
        .select(
          '-_id rollNo name grade section attendance busRoute busLate ' +
            'restrictionType restrictionReason handover resolutionStatus resolvedOn'
        )
        .lean()

      res.json({ date: match.date, count: rows.length, rows })
    })
  )

  router.get(
    '/students/search',
    api(async (req, res) => {
      const query = String(req.query.q || '').trim()
      if (query.length < 2) {
        res.json({ students: [] })
        return
      }

      const rx = new RegExp(escapeRegex(query), 'i')
      const students = await Student.find({ $or: [{ rollNo: rx }, { name: rx }] })
        .limit(8)
        .select('rollNo name grade section busRoute')
        .lean()

      const rollNos = students.map((student) => student.rollNo)
      const activeSince = isoDaysAgo(ACTIVE_WINDOW_DAYS)
      const stats = await DailyRecord.aggregate([
        { $match: { rollNo: { $in: rollNos } } },
        {
          $group: {
            _id: '$rollNo',
            busLateCount: { $sum: { $cond: ['$busLate', 1, 0] } },
            repeatResolutions: {
              $sum: { $cond: [{ $eq: ['$resolutionStatus', 'resolved'] }, 1, 0] },
            },
            lastDate: { $max: '$date' },
            pending: {
              $push: {
                $cond: [
                  {
                    $and: [
                      {
                        $in: [
                          '$resolutionStatus',
                          ['pending', 'acknowledged', 'absent', 'excused'],
                        ],
                      },
                      { $ne: ['$restrictionType', null] },
                      { $gte: ['$date', activeSince] },
                    ],
                  },
                  {
                    type: '$restrictionType',
                    reason: '$restrictionReason',
                    status: '$resolutionStatus',
                    date: '$date',
                  },
                  null,
                ],
              },
            },
          },
        },
        {
          $project: {
            busLateCount: 1,
            repeatResolutions: 1,
            lastDate: 1,
            activeRestrictions: { $setDifference: [{ $setUnion: ['$pending'] }, [null]] },
          },
        },
      ])

      const byRoll = new Map(stats.map((row) => [row._id, row]))
      res.json({
        students: students.map((student) => {
          const stat = byRoll.get(student.rollNo)
          return {
            ...student,
            busLateCount: stat?.busLateCount || 0,
            repeatResolutions: stat?.repeatResolutions || 0,
            activeRestrictions: stat?.activeRestrictions || [],
            lastDate: stat?.lastDate || null,
          }
        }),
      })
    })
  )

  router.get(
    '/students/:rollNo',
    api(async (req, res) => {
      const rollNo = String(req.params.rollNo).toUpperCase()
      const student = await Student.findOne({ rollNo }).lean()
      if (!student) {
        res.status(404).json({ error: `No student with roll number ${rollNo}` })
        return
      }
      // The NCs still standing for this student up to the day being viewed.
      const upTo = req.query.date || todayIso()

      const [activeRestrictions, repeatResolutions, busLateHistory, recent, ncTotals] = await Promise.all([
        DailyRecord.find({
          rollNo,
          resolutionStatus: { $in: ['pending', 'acknowledged', 'absent', 'excused'] },
          date: { $gte: isoDaysAgo(ACTIVE_WINDOW_DAYS) },
        })
          .sort({ date: -1 })
          .select('-_id date restrictionType restrictionReason resolutionStatus')
          .lean(),
        DailyRecord.countDocuments({ rollNo, resolutionStatus: 'resolved' }),
        DailyRecord.find({ rollNo, busLate: true })
          .sort({ date: -1 })
          .limit(8)
          .select('-_id date busRoute')
          .lean(),
        DailyRecord.find({ rollNo })
          .sort({ date: -1 })
          .limit(7)
          .select('-_id date attendance restrictionReason resolutionStatus')
          .lean(),
        outstandingNcs({ grade: student.grade, section: student.section, upTo, rollNos: [rollNo] }),
      ])

      res.json({
        student,
        activeRestrictions,
        repeatResolutions,
        busLateHistory,
        recent,
        ncCount: Number(ncTotals.get(rollNo)?.count) || 0,
      })
    })
  )

  // ---- gate & security ----------------------------------------------------

  router.get(
    '/gate/today',
    api(async (req, res) => {
      await ensureToday()
      const date = req.query.date || todayIso()

      const [
        exitRestricted,
        authMessages,
        sentHomeRecords,
        excusedExits,
        gateLogs,
        busLogs,
      ] = await Promise.all([
        DailyRecord.find({
          date,
          restrictionType: 'exit',
          resolutionStatus: { $in: ['pending', 'acknowledged'] },
        })
          .sort({ grade: 1, section: 1, rollNo: 1 })
          .select('rollNo name grade section restrictionReason resolutionStatus restrictionEndDate restrictionUntilResolved gateExitTime')
          .lean(),
        LeaderMessage.find({
          date,
          type: 'authorized-exit',
        })
          .sort({ sentAt: -1 })
          .lean(),
        DailyRecord.find({
          date,
          handover: true,
          handoverOutcome: 'sent-home',
        })
          .sort({ grade: 1, section: 1, rollNo: 1 })
          .select('rollNo name grade section handoverAt resolutionNote gateExitTime')
          .lean(),
        DailyRecord.find({
          date,
          restrictionType: 'exit',
          resolutionStatus: 'excused',
        })
          .sort({ grade: 1, section: 1, rollNo: 1 })
          .select('rollNo name grade section excusedApprover restrictionReason resolutionNote gateExitTime')
          .lean(),
        GateLog ? GateLog.find({ date }).sort({ createdAt: -1 }).limit(100).lean() : [],
        BusLog.find({ date })
          .lean()
          .then((rows) => rows.sort((a, b) => byRoute(a.route, b.route))),
      ])

      // The gate shows the same live lateness as transport, using each route's
      // own cut-off rather than a single default or the last stored flag.
      const settings = await loadSettings(Settings)
      const busRiders = await DailyRecord.find({ date, busRoute: { $ne: null } })
        .select('rollNo name grade section busRoute rider')
        .lean()
      const buses = busLogs.map((bus) => {
        const arrival = toMinutes(bus.arrivalTime)
        const cutoff = routeCutoffFor(settings, bus.route)
        const cutoffMin = toMinutes(cutoff)
        const overridden = bus.overrideLate === true || bus.overrideLate === false
        const late = overridden
          ? bus.overrideLate
          : arrival !== null && arrival > cutoffMin
        const students = busRiders
          .filter((record) => record.busRoute === bus.route && record.rider !== false)
          .sort((a, b) => a.rollNo.localeCompare(b.rollNo))
          .map((record) => ({
            rollNo: record.rollNo,
            name: record.name,
            classLabel: `${record.grade === 'PU1' ? '11' : '12'}${record.section}`,
          }))
        return {
          ...bus,
          late,
          cutoff,
          students,
          affectedStudents: students.length,
          scheduledTime: routeScheduleFor(settings, bus.route, bus.scheduledTime) || null,
        }
      })

      const passesMap = new Map()

      for (const msg of authMessages) {
        for (const st of msg.students || []) {
          if (!st.rollNo) continue
          const key = st.rollNo.toUpperCase()
          if (!passesMap.has(key)) {
            passesMap.set(key, {
              id: `msg-${msg._id}-${st.rollNo}`,
              rollNo: st.rollNo,
              name: st.name,
              grade: msg.grade,
              section: msg.section,
              classLabel: `${msg.grade === 'PU1' ? '11' : '12'}${msg.section}`,
              exitTime: msg.exitTime || msg.sentAt,
              approvedBy: msg.sender || 'Class Teacher',
              reason: msg.body || 'Authorized early exit',
              source: 'authorized-exit',
              gateExitTime: null,
              exited: false,
            })
          }
        }
      }

      for (const rec of sentHomeRecords) {
        const key = rec.rollNo.toUpperCase()
        if (!passesMap.has(key)) {
          passesMap.set(key, {
            id: `handover-${rec._id}`,
            rollNo: rec.rollNo,
            name: rec.name,
            grade: rec.grade,
            section: rec.section,
            classLabel: `${rec.grade === 'PU1' ? '11' : '12'}${rec.section}`,
            exitTime: rec.handoverAt || 'Desk Clear',
            approvedBy: 'Admin Desk',
            reason: rec.resolutionNote || 'Sent home by administration',
            source: 'handover-sent-home',
            gateExitTime: rec.gateExitTime || null,
            exited: Boolean(rec.gateExitTime),
          })
        }
      }

      for (const rec of excusedExits) {
        const key = rec.rollNo.toUpperCase()
        if (!passesMap.has(key)) {
          passesMap.set(key, {
            id: `excused-${rec._id}`,
            rollNo: rec.rollNo,
            name: rec.name,
            grade: rec.grade,
            section: rec.section,
            classLabel: `${rec.grade === 'PU1' ? '11' : '12'}${rec.section}`,
            exitTime: 'Excused',
            approvedBy: rec.excusedApprover || 'Coordinator',
            reason: rec.resolutionNote || `Excused: ${rec.restrictionReason}`,
            source: 'excused',
            gateExitTime: rec.gateExitTime || null,
            exited: Boolean(rec.gateExitTime),
          })
        }
      }

      const exitedRollNos = new Set()
      for (const log of gateLogs) {
        if (log.type === 'exit' && log.rollNo) {
          exitedRollNos.add(log.rollNo.toUpperCase())
        }
      }

      const passList = Array.from(passesMap.values()).map((p) => {
        const hasExited = p.exited || exitedRollNos.has(p.rollNo.toUpperCase())
        return {
          ...p,
          exited: hasExited,
        }
      })

      const restrictionsList = exitRestricted.map((r) => ({
        ...r,
        classLabel: `${r.grade === 'PU1' ? '11' : '12'}${r.section}`,
      }))

      const summary = {
        activeRestrictions: exitRestricted.length,
        authorizedPasses: passList.length,
        exitedCount:
          passList.filter((p) => p.exited).length +
          gateLogs.filter(
            (l) => l.type === 'exit' && !passesMap.has(l.rollNo?.toUpperCase())
          ).length,
        blockedAttempts: gateLogs.filter((l) => l.type === 'blocked_attempt').length,
        totalLogs: gateLogs.length,
        buses: {
          total: buses.length,
          arrived: buses.filter((b) => b.arrivalTime !== null).length,
          late: buses.filter((b) => b.late).length,
        },
      }

      res.json({
        date,
        summary,
        passes: passList,
        restrictions: restrictionsList,
        logs: gateLogs,
        buses,
      })
    })
  )

  router.get(
    '/gate/check/:rollNo',
    api(async (req, res) => {
      await ensureToday()
      const rollNo = String(req.params.rollNo || '').trim().toUpperCase()
      const date = req.query.date || todayIso()

      const student = await Student.findOne({ rollNo }).lean()
      if (!student) {
        res.status(404).json({ error: `Student with roll number "${rollNo}" not found on roster.` })
        return
      }

      const [dailyRecord, authMessage, gateLogs] = await Promise.all([
        DailyRecord.findOne({ date, rollNo }).lean(),
        LeaderMessage.findOne({
          date,
          type: 'authorized-exit',
          'students.rollNo': rollNo,
        }).lean(),
        GateLog ? GateLog.find({ rollNo }).sort({ createdAt: -1 }).limit(8).lean() : [],
      ])

      const isExitRestricted =
        dailyRecord?.restrictionType === 'exit' &&
        ['pending', 'acknowledged'].includes(dailyRecord.resolutionStatus)

      const isHandoverSentHome =
        dailyRecord?.handover === true && dailyRecord.handoverOutcome === 'sent-home'

      const isExcusedExit =
        dailyRecord?.restrictionType === 'exit' &&
        dailyRecord.resolutionStatus === 'excused'

      const hasAuthorizedPass = Boolean(authMessage) || isHandoverSentHome || isExcusedExit

      let status = 'regular'
      let reason = null
      let approvedBy = null
      let exitTime = null
      let details = 'Regular student profile. No early exit pass recorded for today.'

      if (isExitRestricted) {
        status = 'blocked'
        reason = dailyRecord.restrictionReason
        approvedBy = null
        details = `BLOCKED: Active exit restriction (${dailyRecord.restrictionReason}). Do not permit student to leave campus.`
      } else if (hasAuthorizedPass) {
        status = 'authorized'
        if (authMessage) {
          reason = authMessage.body || 'Authorized Early Exit'
          approvedBy = authMessage.sender || 'Class Teacher'
          exitTime = authMessage.exitTime || authMessage.sentAt
          details = 'Authorized gate pass verified by teacher/coordinator.'
        } else if (isHandoverSentHome) {
          reason = dailyRecord.resolutionNote || 'Sent home by administration'
          approvedBy = 'Admin Desk'
          exitTime = dailyRecord.handoverAt || 'Desk Clear'
          details = 'Student cleared to be sent home by administration.'
        } else if (isExcusedExit) {
          reason = dailyRecord.resolutionNote || `Excused: ${dailyRecord.restrictionReason}`
          approvedBy = dailyRecord.excusedApprover || 'Coordinator'
          exitTime = 'Excused'
          details = 'Exit restriction was formally excused by coordinator.'
        }
      }

      const hasExited =
        Boolean(dailyRecord?.gateExitTime) ||
        gateLogs.some((l) => l.date === date && l.type === 'exit')

      res.json({
        ok: true,
        student: {
          ...student,
          classLabel: `${student.grade === 'PU1' ? '11' : '12'}${student.section}`,
        },
        dailyRecord: dailyRecord || null,
        clearance: {
          status,
          isBlocked: status === 'blocked',
          isAuthorized: status === 'authorized',
          isExited: hasExited,
          exitedAt: dailyRecord?.gateExitTime || null,
          reason,
          approvedBy,
          exitTime,
          details,
        },
        recentLogs: gateLogs,
      })
    })
  )

  router.post(
    '/gate/log',
    api(async (req, res) => {
      const { rollNo, type = 'exit', status = 'authorized', passDetails = '', remarks = '' } =
        req.body || {}

      if (!rollNo) throw httpError(400, 'Student roll number is required.')
      const normalizedRoll = String(rollNo).trim().toUpperCase()

      const student = await Student.findOne({ rollNo: normalizedRoll }).lean()
      if (!student) throw httpError(404, `Student with roll number "${normalizedRoll}" not found.`)

      const day = req.body?.date || todayIso()
      const time = nowClock()

      let log = null
      if (GateLog) {
        log = await GateLog.create({
          date: day,
          time,
          timestamp: new Date(),
          rollNo: student.rollNo,
          name: student.name,
          grade: student.grade,
          section: student.section,
          busRoute: student.busRoute || null,
          type: ['exit', 'entry', 'blocked_attempt'].includes(type) ? type : 'exit',
          status: ['authorized', 'blocked', 'regular', 'late_entry', 'handover'].includes(status)
            ? status
            : 'authorized',
          passDetails: passDetails ? String(passDetails).slice(0, 300) : null,
          remarks: remarks ? String(remarks).slice(0, 300) : null,
          loggedBy: req.user?.email || 'Gate Security',
        })
      }

      if (type === 'exit') {
        await DailyRecord.updateOne(
          { date: day, rollNo: student.rollNo },
          { $set: { gateExitTime: time, gateVerifiedBy: req.user?.email || 'Gate Security' } }
        )
      }

      const auditAction =
        type === 'blocked_attempt'
          ? 'Gate exit blocked'
          : type === 'entry'
          ? 'Gate entry logged'
          : 'Gate exit verified'

      await writeAudit(
        AuditLog,
        auditAction,
        `${student.rollNo} (${student.name}, ${student.grade}/${student.section}): ${status} at ${time}${
          remarks ? ` [${remarks}]` : ''
        }`
      )

      res.status(201).json({ ok: true, log, time })
    })
  )

  router.get(
    '/gate/logs',
    api(async (req, res) => {
      const date = req.query.date || todayIso()
      const limit = Math.min(Number(req.query.limit || 100), 200)
      const logs = GateLog
        ? await GateLog.find({ date }).sort({ createdAt: -1 }).limit(limit).lean()
        : []
      res.json({ date, logs })
    })
  )

  // ---- daily notes & in-app data sheet ------------------------------------

  router.get(
    '/notes',
    api(async (req, res) => {
      await ensureToday()
      const date = req.query.date || todayIso()

      const filter = { date }
      if (req.query.category && req.query.category !== 'ALL') {
        filter.category = req.query.category
      }
      if (req.query.status && req.query.status !== 'ALL') {
        filter.status = req.query.status
      }
      if (req.query.grade && req.query.grade !== 'ALL') {
        filter.grade = req.query.grade
      }
      if (req.query.section && req.query.section !== 'ALL') {
        filter.section = req.query.section
      }
      if (req.query.q) {
        const rx = new RegExp(escapeRegex(req.query.q.trim()), 'i')
        filter.$or = [{ rollNo: rx }, { name: rx }, { content: rx }]
      }

      const [notes, allDateNotes] = await Promise.all([
        DailyNote ? DailyNote.find(filter).sort({ createdAt: -1 }).limit(150).lean() : [],
        DailyNote ? DailyNote.find({ date }).select('category status').lean() : [],
      ])

      const summary = {
        total: allDateNotes.length,
        active: allDateNotes.filter((n) => n.status === 'active').length,
        applied: allDateNotes.filter((n) => n.status === 'applied').length,
        exitRestrictions: allDateNotes.filter((n) => n.category === 'exit_restriction').length,
        entryRestrictions: allDateNotes.filter((n) => n.category === 'entry_restriction').length,
        incidents: allDateNotes.filter((n) =>
          ['discipline', 'general', 'medical', 'parent_call', 'late_arrival'].includes(n.category)
        ).length,
      }

      res.json({ date, notes, summary })
    })
  )

  router.post(
    '/notes',
    api(async (req, res) => {
      const { rollNo, content, category = 'general', date } = req.body || {}
      if (!content || !String(content).trim()) {
        throw httpError(400, 'Note description or details are required.')
      }

      const day = date || todayIso()
      const time = nowClock()
      let student = null

      if (rollNo && String(rollNo).trim()) {
        const normRoll = String(rollNo).trim().toUpperCase()
        student = await Student.findOne({ rollNo: normRoll }).lean()
      }

      const note = DailyNote
        ? await DailyNote.create({
            date: day,
            time,
            rollNo: student?.rollNo || (rollNo ? String(rollNo).trim().toUpperCase() : null),
            name: student?.name || null,
            grade: student?.grade || null,
            section: student?.section || null,
            category: [
              'exit_restriction',
              'entry_restriction',
              'late_arrival',
              'discipline',
              'medical',
              'parent_call',
              'general',
            ].includes(category)
              ? category
              : 'general',
            content: String(content).trim(),
            status: 'active',
            author: req.user?.name || req.user?.email || 'Coordinator',
          })
        : null

      await writeAudit(
        AuditLog,
        'Daily note recorded',
        `${student ? `${student.rollNo} (${student.name})` : 'General'}: ${category}: ${String(content).slice(0, 60)}`
      )

      res.status(201).json({ ok: true, note })
    })
  )

  router.put(
    '/notes/:id',
    api(async (req, res) => {
      const { content, status, category } = req.body || {}
      const patch = {}
      if (content !== undefined) patch.content = String(content).trim()
      if (status !== undefined) patch.status = status
      if (category !== undefined) patch.category = category

      const note = await DailyNote.findByIdAndUpdate(req.params.id, { $set: patch }, { new: true }).lean()
      if (!note) throw httpError(404, 'Note not found.')

      res.json({ ok: true, note })
    })
  )

  router.delete(
    '/notes/:id',
    api(async (req, res) => {
      const note = await DailyNote.findByIdAndDelete(req.params.id).lean()
      if (!note) throw httpError(404, 'Note not found.')
      res.json({ ok: true, deleted: true })
    })
  )

  router.post(
    '/notes/:id/apply',
    api(async (req, res) => {
      const note = await DailyNote.findById(req.params.id)
      if (!note) throw httpError(404, 'Note not found.')
      if (!note.rollNo) throw httpError(400, 'This note is not attached to a student roll number.')

      const student = await Student.findOne({ rollNo: note.rollNo }).lean()
      if (!student) throw httpError(404, 'Student not found on master roster.')

      const { applyType = 'exit', reason, subjects = [], untilResolved = true, endDate = null } =
        req.body || {}

      const day = note.date || todayIso()

      if (applyType === 'exit') {
        const effectiveReason = reason || note.content
        await DailyRecord.findOneAndUpdate(
          { date: day, rollNo: student.rollNo },
          {
            $set: {
              restrictionType: 'exit',
              restrictionReason: effectiveReason,
              resolutionStatus: 'pending',
              restrictionEndDate: untilResolved ? null : endDate,
              restrictionUntilResolved: Boolean(untilResolved),
              pendingSubjects: [],
              handover: false,
              resolvedOn: null,
            },
            $setOnInsert: {
              date: day,
              student: student._id,
              rollNo: student.rollNo,
              name: student.name,
              grade: student.grade,
              section: student.section,
              attendance: 'present',
              busRoute: student.busRoute,
              busLate: false,
            },
          },
          { upsert: true }
        )

        note.status = 'applied'
        note.appliedAs = 'exit_restriction'
        await note.save()

        await writeAudit(
          AuditLog,
          'Note applied as exit restriction',
          `${student.rollNo}: ${effectiveReason}`
        )
      } else if (applyType === 'entry') {
        let picked = Array.isArray(subjects) && subjects.length ? subjects : [note.content]
        await DailyRecord.findOneAndUpdate(
          { date: day, rollNo: student.rollNo },
          {
            $set: {
              restrictionType: 'entry',
              restrictionReason: picked.join(', '),
              pendingSubjects: picked,
              resolutionStatus: 'pending',
              restrictionEndDate: null,
              restrictionUntilResolved: false,
              handover: false,
              resolvedOn: null,
            },
            $setOnInsert: {
              date: day,
              student: student._id,
              rollNo: student.rollNo,
              name: student.name,
              grade: student.grade,
              section: student.section,
              attendance: 'present',
              busRoute: student.busRoute,
              busLate: false,
            },
          },
          { upsert: true }
        )

        note.status = 'applied'
        note.appliedAs = 'entry_restriction'
        await note.save()

        await writeAudit(
          AuditLog,
          'Note applied as entry restriction',
          `${student.rollNo}: ${picked.join(', ')}`
        )
      }

      res.json({ ok: true, note })
    })
  )

  // ---- admin data entry: the workbook's daily sheets ----------------------

  const EXIT_SHEET_STATUSES = ['pending', 'acknowledged', 'absent', 'excused', 'resolved']

  // Two requests can race for the same day's row; a duplicate insert is fine.
  const bulkWriteSafe = async (Model, ops) => {
    if (!ops.length) return
    try {
      await Model.bulkWrite(ops, { ordered: false })
    } catch (error) {
      const duplicatesOnly =
        error?.code === 11000 ||
        (Array.isArray(error?.writeErrors) &&
          error.writeErrors.every((entry) => entry?.code === 11000))
      if (!duplicatesOnly) throw error
    }
  }

  const insertDefaults = (day, student) => ({
    date: day,
    student: student._id,
    rollNo: student.rollNo,
    name: student.name,
    grade: student.grade,
    section: student.section,
    attendance: 'present',
    busRoute: student.busRoute,
    busLate: false,
  })

  router.get(
    '/datasheet/:date',
    api(async (req, res) => {
      await ensureToday()
      const date = req.params.date || todayIso()

      const [records, nc] = await Promise.all([
        DailyRecord.find({ date, restrictionType: { $in: ['exit', 'entry'] } })
          .sort({ section: 1, rollNo: 1 })
          .select(
            '-_id rollNo name grade section restrictionType restrictionReason ' +
              'restrictionUntilResolved restrictionEndDate pendingSubjects resolutionStatus resolvedOn'
          )
          .lean(),
        SectionNc
          ? SectionNc.find({ date }).select('-_id grade section count students updatedInNe').lean()
          : [],
      ])

      res.json({
        date,
        exit: records
          .filter((row) => row.restrictionType === 'exit')
          .map((row) => ({
            ...row,
            classLabel: classLabelOf(row.grade, row.section),
            status: row.resolutionStatus,
          })),
        entry: records
          .filter((row) => row.restrictionType === 'entry')
          .map((row) => ({
            ...row,
            classLabel: classLabelOf(row.grade, row.section),
            subjects: (row.pendingSubjects || []).join(', '),
          })),
        nc,
      })
    })
  )

  router.get(
    '/datasheet/:date/nc/:grade/:section/students',
    api(async (req, res) => {
      const grade = ['PU1', 'PU2'].includes(req.params.grade) ? req.params.grade : null
      const section = String(req.params.section || '').trim().toUpperCase()
      if (!grade || !section) throw httpError(400, 'Choose a valid grade and section.')

      const date = req.params.date || todayIso()
      const [students, totals, sectionNc] = await Promise.all([
        Student.find({ grade, section })
          .sort({ rollNo: 1 })
          .select('rollNo name grade section')
          .lean(),
        outstandingNcs({ grade, section, upTo: date }),
        SectionNc ? SectionNc.findOne({ date, grade, section }).lean() : null,
      ])

      const listedRolls = new Set(
        (sectionNc?.students || [])
          .map((roll) => String(roll || '').trim().toUpperCase())
          .filter(Boolean)
      )

      // Each student carries every NC still standing, so the coordinator can
      // see how many are there before reducing one.
      res.json({
        students: students.map((student) => {
          const total = totals.get(student.rollNo) || null
          const listed = listedRolls.has(student.rollNo)
          return {
            ...student,
            ncCount: Math.max(Number(total?.count) || 0, listed ? 1 : 0),
            ncReason: total?.reason || (listed ? 'Coordinator CC NC' : null),
          }
        }),
      })
    })
  )

  router.post(
    '/datasheet/entry',
    api(async (req, res) => {
      const { sheet, rows = [], removed = [], date } = req.body || {}
      if (sheet !== 'exit' && sheet !== 'entry') {
        throw httpError(400, 'Choose the exit or entry restriction sheet.')
      }
      if (!Array.isArray(rows) || !Array.isArray(removed)) {
        throw httpError(400, 'Rows must be a list.')
      }

      const day = date || todayIso()
      const author = req.user?.name || req.user?.email || 'Coordinator'
      const removedRolls = removed
        .map((roll) => String(roll || '').trim().toUpperCase())
        .filter(Boolean)
      const rollNos = [
        ...rows.map((row) => String(row.rollNo || '').trim().toUpperCase()),
        ...removedRolls,
      ].filter(Boolean)

      if (rollNos.length === 0) {
        throw httpError(400, 'Add at least one roll number to the sheet.')
      }

      // Only the rows being saved are read off the roster, and the sheet is
      // written in one bulk call: a query per row made a full sheet slow.
      const students = await Student.find({ rollNo: { $in: rollNos } })
        .select('_id rollNo name grade section busRoute')
        .lean()
      const studentMap = new Map(students.map((student) => [student.rollNo, student]))
      // Saving the sheet again must not undo a class teacher's acknowledgement
      // of a restriction that has not changed, so the row as it stands is read
      // first and only a fresh restriction loses its acknowledgement.
      const existing = rollNos.length
        ? await DailyRecord.find({ date: day, rollNo: { $in: rollNos } })
            .select('rollNo restrictionType restrictionReason')
            .lean()
        : []
      const existingMap = new Map(existing.map((row) => [row.rollNo, row]))
      const ackReset = (rollNo, type, reason) => {
        const before = existingMap.get(rollNo)
        const unchanged =
          before &&
          before.restrictionType === type &&
          (before.restrictionReason || '') === (reason || '')
        return unchanged ? {} : { uploadAcknowledgedAt: null, uploadAcknowledgedBy: null }
      }
      const errors = []
      let saved = 0
      const ops = []

      // A row the coordinator deleted from the sheet is cleared from the
      // register for that day only; other days keep their history.
      const clearedRolls = removedRolls.filter((rollNo) => studentMap.has(rollNo))
      let cleared = 0
      if (clearedRolls.length) {
        await DailyRecord.updateMany(
          { date: day, rollNo: { $in: clearedRolls }, restrictionType: sheet },
          {
            $set: {
              restrictionType: null,
              restrictionReason: null,
              restrictionEndDate: null,
              restrictionUntilResolved: false,
              pendingSubjects: [],
              resolutionStatus: 'none',
              resolvedOn: null,
            },
          }
        )
        // Cleared rows are reported as removed, not as rows saved: the sheet
        // no longer holds them after the save.
        cleared += clearedRolls.length
      }

      for (const row of rows) {
        const rollNo = String(row.rollNo || '').trim().toUpperCase()
        if (!rollNo) continue

        const student = studentMap.get(rollNo)
        if (!student) {
          errors.push({ rollNo, error: 'Student not found on master roster' })
          continue
        }

        if (sheet === 'exit') {
          const status = EXIT_SHEET_STATUSES.includes(row.status) ? row.status : 'pending'
          const reason = String(row.reason || '').trim() || 'Noted by coordinator'
          const resolved = status === 'resolved'
          ops.push({
            updateOne: {
              filter: { date: day, rollNo },
              update: {
                $set: {
                  restrictionType: 'exit',
                  restrictionReason: reason,
                  restrictionUntilResolved: !resolved,
                  restrictionEndDate: null,
                  pendingSubjects: [],
                  resolutionStatus: status,
                  resolvedOn: resolved ? day : null,
                  // A fresh upload has to be acknowledged again.
                  ...ackReset(rollNo, 'exit', reason),
                },
                $setOnInsert: insertDefaults(day, student),
              },
              upsert: true,
            },
          })
        } else {
          const subjects = String(row.subjects || '')
            .split(/[,;/+]+/)
            .map((item) => item.trim())
            .filter(Boolean)
          const entryReason = subjects.length ? subjects.join(', ') : 'All Subjects'
          ops.push({
            updateOne: {
              filter: { date: day, rollNo },
              update: {
                $set: {
                  restrictionType: 'entry',
                  restrictionReason: entryReason,
                  pendingSubjects: subjects.length ? subjects : ['All Subjects'],
                  restrictionUntilResolved: false,
                  restrictionEndDate: null,
                  resolutionStatus: 'pending',
                  resolvedOn: null,
                  ...ackReset(rollNo, 'entry', entryReason),
                },
                $setOnInsert: insertDefaults(day, student),
              },
              upsert: true,
            },
          })
        }
        saved += 1
      }

      await bulkWriteSafe(DailyRecord, ops)

      // A student who is already on yesterday's sheet is worth flagging: the
      // coordinator may be repeating a row that was never cleared.
      const savedRolls = [
        ...new Set(
          rows
            .map((row) => String(row.rollNo || '').trim().toUpperCase())
            .filter((rollNo) => rollNo && studentMap.has(rollNo))
        ),
      ]
      let repeats = []
      if (savedRolls.length) {
        const yesterday = previousIso(day)
        const previous = yesterday
          ? await DailyRecord.find({
              date: yesterday,
              rollNo: { $in: savedRolls },
              restrictionType: sheet,
            })
              .select('rollNo name grade section restrictionReason pendingSubjects')
              .lean()
          : []
        repeats = previous.map((row) => ({
          rollNo: row.rollNo,
          name: row.name,
          classLabel: classLabelOf(row.grade, row.section),
          reason:
            sheet === 'exit'
              ? row.restrictionReason || ''
              : (row.pendingSubjects || []).join(', '),
          date: yesterday,
        }))
      }

      await writeAudit(
        AuditLog,
        `Data entry: ${sheet} restriction sheet`,
        `${saved} row(s) saved for ${day} by ${author}`
      )

      // The coordinator must finish every section's data before the daily
      // deadline; a later save is still kept so mistakes can be corrected,
      // but the screen flags it as late.
      const late = day === todayIso() && clockNow() > toMinutes(ENTRY_CUTOFF)

      res.json({ ok: true, saved, cleared, errors, repeats, cutoff: ENTRY_CUTOFF, late })
    })
  )

  // ---- carry-over of unresolved exit restrictions ------------------------

  // The previous school day, so a Monday picks up Saturday's list.
  const previousSchoolDay = (iso) => {
    let day = previousIso(iso)
    for (let guard = 0; guard < 7 && day; guard += 1) {
      if (isSchoolDay(day)) return day
      day = previousIso(day)
    }
    return day
  }

  // A student whose exit restriction was not resolved (absent, excused, did
  // not turn up for the extra class, or simply acknowledged) is put on the
  // next school day's sheet automatically. The coordinator is told why, and
  // can append another reason from the data-entry pop-up.
  router.post(
    '/datasheet/carry-over',
    api(async (req, res) => {
      const date = req.body?.date || todayIso()
      const previous = previousSchoolDay(date)

      const [yesterday, today] = await Promise.all([
        previous
          ? DailyRecord.find({
              date: previous,
              restrictionType: 'exit',
              resolutionStatus: { $ne: 'resolved' },
            })
              .sort({ grade: 1, section: 1, rollNo: 1 })
              .lean()
          : [],
        DailyRecord.find({ date }).select('rollNo restrictionType restrictionReason').lean(),
      ])

      const existing = new Map(today.map((row) => [row.rollNo, row]))
      const items = []

      // Decide what moves before touching the register, so a full carry-over is
      // one roster read and two bulk writes instead of a query per student.
      const pending = []
      const alreadyListed = []
      // Carried on an earlier load and then removed from today's sheet by hand.
      // The row is not put back on its own, but the pop-up still lists the
      // student so the coordinator can add them again.
      const movedForward = []
      for (const row of yesterday) {
        const current = existing.get(row.rollNo)
        // A row already on today's sheet is reported back every time the
        // coordinator opens the day, not only on the first load.
        if (current && current.restrictionType === 'exit') {
          alreadyListed.push(row)
          continue
        }
        // One carry per day: a row already moved forward is never repeated, so
        // a coordinator who removes it by hand keeps it removed.
        if (row.carriedToDate === date) {
          movedForward.push(row)
          continue
        }
        pending.push(row)
      }

      const rollNos = [
        ...new Set([...pending, ...alreadyListed, ...movedForward].map((row) => row.rollNo)),
      ]
      const students = rollNos.length
        ? await Student.find({ rollNo: { $in: rollNos } })
            .select('_id rollNo name grade section busRoute')
            .lean()
        : []
      const studentMap = new Map(students.map((student) => [student.rollNo, student]))

      // What puts yesterday's restriction on today's sheet as a fresh row.
      const carriedFields = (row, student) => ({
        $set: {
          restrictionType: 'exit',
          restrictionReason: row.restrictionReason || 'Exit restriction',
          restrictionUntilResolved: true,
          restrictionEndDate: null,
          pendingSubjects: [],
          resolutionStatus: 'pending',
          resolvedOn: null,
          acknowledgedBy: null,
          acknowledgedAt: null,
          uploadAcknowledgedAt: null,
          uploadAcknowledgedBy: null,
          extraClassStatus: null,
          extraClassMarkedAt: null,
          extraClassMarkedBy: null,
          carriedToDate: null,
        },
        $setOnInsert: insertDefaults(date, student),
      })

      const carryOps = []
      const markOps = alreadyListed.map((row) => ({
        updateOne: { filter: { _id: row._id }, update: { $set: { carriedToDate: date } } },
      }))

      for (const row of pending) {
        const student = studentMap.get(row.rollNo)
        // A student no longer on the roster keeps the row unmarked so it is
        // picked up again once they are back.
        if (!student) continue

        carryOps.push({
          updateOne: {
            filter: { date, rollNo: row.rollNo },
            update: carriedFields(row, student),
            upsert: true,
          },
        })
        markOps.push({
          updateOne: { filter: { _id: row._id }, update: { $set: { carriedToDate: date } } },
        })
      }

      // Every student who did not serve yesterday's extra class is reported,
      // whether their row is on today's sheet, was carried over on this load,
      // or is not on it at all.
      const listedSet = new Set(alreadyListed.map((row) => row.rollNo))
      const removedSet = new Set(movedForward.map((row) => row.rollNo))
      const reported = new Set(
        [...pending, ...alreadyListed, ...movedForward].map((row) => row.rollNo)
      )
      for (const row of yesterday) {
        if (!reported.has(row.rollNo)) continue
        const student = studentMap.get(row.rollNo)
        if (!student) continue
        items.push({
          rollNo: row.rollNo,
          name: student.name,
          classLabel: classLabelOf(student.grade, student.section),
          reason: row.restrictionReason || 'Exit restriction',
          status: row.resolutionStatus || 'pending',
          extraClass: row.extraClassStatus || null,
          carriedFrom: previous,
          onTodaySheet: listedSet.has(row.rollNo),
          removed: removedSet.has(row.rollNo),
        })
      }

      // Today's rows are written before yesterday's are marked carried, so a
      // failed write can never lose a carry.
      await bulkWriteSafe(DailyRecord, carryOps)
      await bulkWriteSafe(DailyRecord, markOps)

      // Ticking a student in the pop-up puts that row back on today's sheet,
      // even when an earlier load carried it and the row was later removed.
      const adds = (Array.isArray(req.body?.items) ? req.body.items : [])
        .filter((update) => update?.add)
        .map((update) => String(update.rollNo || '').trim().toUpperCase())
        .filter(Boolean)

      if (adds.length) {
        const wanted = new Set(adds)
        const picks = yesterday.filter((row) => wanted.has(row.rollNo))
        const addOps = []
        for (const row of picks) {
          const student = studentMap.get(row.rollNo)
          if (!student) continue
          addOps.push({
            updateOne: {
              filter: { date, rollNo: row.rollNo },
              update: carriedFields(row, student),
              upsert: true,
            },
          })
        }
        await bulkWriteSafe(DailyRecord, addOps)
        await writeAudit(
          AuditLog,
          'Exit restrictions added from yesterday',
          `${addOps.length} row(s) from ${previous} to ${date}`
        )
      }

      // Unticking a student in the pop-up takes their exit row off today's
      // sheet, so the coordinator can drop a carry that should not stand.
      const removes = (Array.isArray(req.body?.items) ? req.body.items : [])
        .filter((update) => update?.remove)
        .map((update) => String(update.rollNo || '').trim().toUpperCase())
        .filter(Boolean)

      if (removes.length) {
        const dropped = await DailyRecord.deleteMany({
          date,
          rollNo: { $in: [...new Set(removes)] },
          restrictionType: 'exit',
        })
        await writeAudit(
          AuditLog,
          'Exit restrictions taken off the sheet',
          `${dropped.deletedCount} row(s) removed from ${date}`
        )
      }

      // "Add another reason" from the pop-up: appended, never overwritten.
      const extraReasons = (Array.isArray(req.body?.items) ? req.body.items : [])
        .map((update) => ({
          rollNo: String(update.rollNo || '').trim().toUpperCase(),
          extra: String(update.extraReason || '').trim(),
        }))
        .filter((update) => update.rollNo && update.extra)

      if (extraReasons.length) {
        const records = await DailyRecord.find({
          date,
          rollNo: { $in: [...new Set(extraReasons.map((update) => update.rollNo))] },
          restrictionType: 'exit',
        })
          .select('rollNo restrictionReason')
          .lean()
        const byRoll = new Map(records.map((record) => [record.rollNo, record]))
        const reasonOps = []

        for (const { rollNo, extra } of extraReasons) {
          const record = byRoll.get(rollNo)
          if (!record) continue
          const parts = String(record.restrictionReason || 'Exit restriction')
            .split(' · ')
            .map((part) => part.trim())
            .filter(Boolean)
          if (parts.some((part) => part.toLowerCase() === extra.toLowerCase())) continue

          const reason = [...parts, extra].join(' · ')
          record.restrictionReason = reason
          reasonOps.push({
            updateOne: { filter: { _id: record._id }, update: { $set: { restrictionReason: reason } } },
          })
          const listed = items.find((item) => item.rollNo === rollNo)
          if (listed) listed.reason = reason
        }

        await bulkWriteSafe(DailyRecord, reasonOps)
      }

      if (items.length) {
        await writeAudit(
          AuditLog,
          'Exit restrictions carried over',
          `${items.length} row(s) from ${previous} to ${date}`
        )
      }

      res.json({
        ok: true,
        date,
        previousDate: previous,
        added: adds.length,
        removed: removes.length,
        items,
      })
    })
  )

  router.post(
    '/datasheet/nc',
    api(async (req, res) => {
      if (!SectionNc) throw httpError(503, 'The NC sheet is unavailable.')
      const { date, rows = [] } = req.body || {}
      if (!Array.isArray(rows)) throw httpError(400, 'Rows must be a list.')

      const day = date || todayIso()
      const author = req.user?.name || req.user?.email || 'Coordinator'
      let saved = 0

      for (const row of rows) {
        const grade = row.grade === 'PU2' ? 'PU2' : row.grade === 'PU1' ? 'PU1' : null
        const section = String(row.section || '').trim().toUpperCase()
        if (!grade || !section) continue

        const rawStudents = Array.isArray(row.students)
          ? row.students
          : String(row.students || '')
              .split(/[\s,;]+/)
              .map((s) => s.trim().toUpperCase())
              .filter(Boolean)

        const studentList = [...new Set(rawStudents)]
        const count = Math.max(studentList.length, Math.floor(Number(row.count) || 0))

        const previousSection = await SectionNc.findOne({ date: day, grade, section })
          .select('students')
          .lean()
        const selectedStudents = new Set(studentList)
        const removedStudents = (previousSection?.students || []).filter(
          (rollNo) => !selectedStudents.has(rollNo)
        )
        if (removedStudents.length) {
          await DailyRecord.updateMany(
            {
              date: day,
              grade,
              section,
              rollNo: { $in: removedStudents },
              ncReason: 'Coordinator CC NC',
              ncCount: { $lte: 1 },
            },
            { $set: { ncFlag: false, ncCount: 0, ncReason: null, ncAt: null } }
          )
        }

        await SectionNc.findOneAndUpdate(
          { date: day, grade, section },
          { $set: { count, students: studentList, updatedInNe: Boolean(row.updatedInNe), author } },
          { upsert: true, setDefaultsOnInsert: true }
        )

        // Also mark these students' DailyRecords with ncFlag so they appear across register and review
        if (studentList.length > 0) {
          for (const roll of studentList) {
            await DailyRecord.updateOne(
              { date: day, grade, section, rollNo: roll },
              {
                $set: {
                  ncFlag: true,
                  ncReason: 'Coordinator CC NC',
                },
                $max: { ncCount: 1 },
              }
            )
          }
        }

        saved += 1
      }

      await writeAudit(AuditLog, 'Data entry: CC NC sheet', `${saved} section(s) saved for ${day}`)
      res.json({ ok: true, saved })
    })
  )

  // The coordinator can reduce an NC from the same sheet it was given on.
  router.post(
    '/datasheet/nc/reduce',
    api(async (req, res) => {
      const grade = req.body?.grade === 'PU2' ? 'PU2' : req.body?.grade === 'PU1' ? 'PU1' : null
      const section = String(req.body?.section || '').trim().toUpperCase()
      if (!grade || !section) throw httpError(400, 'Choose the section to update.')
      const date = req.body?.date || todayIso()
      const rollNo = String(req.body?.rollNo || '').trim().toUpperCase()

      const result = await reduceStudentNc({
        date,
        grade,
        section,
        rollNo,
        count: req.body?.count,
      })
      const author = req.user?.name || req.user?.email || 'Coordinator'
      await writeAudit(
        AuditLog,
        'Data entry: NC reduced',
        `${rollNo}: ${result.reduced} NC(s), ${result.remaining} left for ${date} by ${author}`
      )
      res.json({ ok: true, rollNo, date, ...result })
    })
  )

  // A scanned ID card gives its NCs from the student's own row, so the count
  // grows by any number and the section's NC sheet follows it.
  router.post(
    '/datasheet/nc/give',
    api(async (req, res) => {
      const day = req.body?.date || todayIso()
      const rollNo = String(req.body?.rollNo || '').trim().toUpperCase()
      if (!rollNo) throw httpError(400, 'Scan or type the student roll number.')
      const count = Math.max(1, Math.round(Number(req.body?.count) || 1))
      const reason = String(req.body?.reason || '').trim() || 'Coordinator NC'

      const student = await Student.findOne({ rollNo }).lean()
      if (!student) throw httpError(404, 'That roll number is not on the master roster.')
      const { grade, section } = student

      await DailyRecord.findOneAndUpdate(
        { date: day, rollNo },
        {
          $set: { ncFlag: true, ncReason: reason, ncAt: nowClock() },
          $inc: { ncCount: count },
          $setOnInsert: {
            date: day,
            student: student._id,
            name: student.name,
            grade,
            section,
            attendance: 'present',
            busRoute: student.busRoute,
            busLate: false,
          },
        },
        { upsert: true, new: true }
      ).lean()

      const author = req.user?.name || req.user?.email || 'Coordinator'
      if (SectionNc) {
        await SectionNc.findOneAndUpdate(
          { date: day, grade, section },
          { $inc: { count }, $addToSet: { students: rollNo }, $set: { author } },
          { upsert: true, setDefaultsOnInsert: true }
        )
      }
      await EntrySection.updateOne(
        { date: day, grade, section, ncCount: { $ne: null } },
        { $inc: { ncCount: count } }
      )

      await writeAudit(
        AuditLog,
        'Data entry: NC given',
        `${rollNo}: ${count} NC(s) by ${author}`
      )
      // The count the profile shows is every NC still standing, not only the
      // ones added today.
      const totals = await outstandingNcs({ grade, section, upTo: day, rollNos: [rollNo] })
      res.json({ ok: true, rollNo, date: day, ncCount: Number(totals.get(rollNo)?.count) || count })
    })
  )

  // ---- super admin: final approval of the acknowledged upload --------------

  router.get(
    '/superadmin/today',
    api(async (req, res) => {
      await ensureToday()
      const date = req.query.date || todayIso()

      const [records, groups, docs, sections, sectionNcs, ncTotals] = await Promise.all([
        DailyRecord.find({ date })
          .select(
            'grade section rollNo name restrictionType restrictionReason pendingSubjects ' +
              'resolutionStatus handover handoverAt acknowledgedBy acknowledgedAt ' +
              'attendance ncFlag ncCount ncReason'
          )
          .lean(),
        Student.aggregate([
          { $group: { _id: { grade: '$grade', section: '$section' } } },
          { $sort: { '_id.section': 1 } },
        ]),
        EntrySection.find({ date }).lean(),
        Section.find({}).select('grade section teacher').lean(),
        SectionNc ? SectionNc.find({ date }).lean() : [],
        DailyRecord.find({ date: { $lte: date }, ncCount: { $gt: 0 } })
          .select('grade section rollNo name ncCount ncReason')
          .sort({ date: 1 })
          .lean(),
      ])

      // Every NC still standing, class by class, so a student whose NC came
      // on an earlier day is listed with the count left.
      const ncTotalsByClass = new Map()
      for (const row of ncTotals) {
        const key = `${row.grade}:${row.section}`
        if (!ncTotalsByClass.has(key)) ncTotalsByClass.set(key, new Map())
        const perClass = ncTotalsByClass.get(key)
        const total = perClass.get(row.rollNo) || {
          rollNo: row.rollNo,
          name: row.name,
          count: 0,
          reason: null,
        }
        total.count += Number(row.ncCount) || 0
        if (row.ncReason) total.reason = row.ncReason
        total.name = row.name || total.name
        perClass.set(row.rollNo, total)
      }

      const teacherBySection = new Map(
        sections.map((item) => [`${item.grade}:${item.section}`, item.teacher])
      )

      const bySection = new Map()
      for (const doc of docs) bySection.set(`${doc.grade}:${doc.section}`, doc)

      const ncBySection = new Map()
      for (const snc of sectionNcs) ncBySection.set(`${snc.grade}:${snc.section}`, snc)

      const sectionRows = groups.map((group) => {
        const { grade, section } = group._id
        const label = classLabelOf(grade, section)
        const mine = records.filter((row) => row.grade === grade && row.section === section)
        const doc = bySection.get(`${grade}:${section}`)

        const exit = mine.filter((row) => row.restrictionType === 'exit')
        const entry = mine.filter((row) => row.restrictionType === 'entry')
        const adminRows = [
          ...exit.map((row) => ({
            type: 'exit',
            rollNo: row.rollNo,
            name: row.name,
            detail: row.restrictionReason || 'Exit restriction',
            status: row.resolutionStatus,
            ncFlag: Boolean(row.ncFlag),
            ncCount: Number(row.ncCount) || (row.ncFlag ? 1 : 0),
            ncReason: row.ncReason || null,
          })),
          ...entry.map((row) => ({
            type: 'entry',
            rollNo: row.rollNo,
            name: row.name,
            detail: (row.pendingSubjects || []).join(', ') || row.restrictionReason || 'All subjects',
            status: row.handover ? 'handed over' : row.resolutionStatus,
            ncFlag: Boolean(row.ncFlag),
            ncCount: Number(row.ncCount) || (row.ncFlag ? 1 : 0),
            ncReason: row.ncReason || null,
          })),
        ].sort((a, b) => a.rollNo.localeCompare(b.rollNo))

        const uploaded = adminRows.length
        // The class teacher acknowledges the upload by setting a status on every
        // row; a row still on "pending" means the section is not ready yet.
        const pendingRows = adminRows.filter(
          (row) => (row.status || 'pending') === 'pending'
        ).length
        const acknowledged = uploaded > 0 && pendingRows === 0
        // Rows are acknowledged one by one from the class register, so the
        // section's acknowledgement time is the newest of those row marks.
        const ackRow = mine
          .filter((row) => row.acknowledgedAt || row.handoverAt)
          .sort((a, b) =>
            String(b.acknowledgedAt || b.handoverAt).localeCompare(
              String(a.acknowledgedAt || a.handoverAt)
            )
          )[0]

        // Every student who still carries an NC, whichever day it came on,
        // plus any the coordinator listed on today's CC NC sheet.
        const ncStudentMap = new Map()
        for (const total of (ncTotalsByClass.get(`${grade}:${section}`)?.values() || [])) {
          ncStudentMap.set(total.rollNo, {
            rollNo: total.rollNo,
            name: total.name,
            reason: total.reason || 'Delayed arrival',
            count: total.count,
          })
        }
        for (const item of adminRows) {
          if (item.ncFlag && item.ncCount > 0 && !ncStudentMap.has(item.rollNo)) {
            ncStudentMap.set(item.rollNo, {
              rollNo: item.rollNo,
              name: item.name,
              reason: item.ncReason || item.detail || 'Crossed 3 NCs',
              count: item.ncCount,
            })
          }
        }
        const snc = ncBySection.get(`${grade}:${section}`)
        if (snc?.students?.length) {
          for (const roll of snc.students) {
            if (!ncStudentMap.has(roll)) {
              const rec = mine.find((r) => r.rollNo === roll)
              ncStudentMap.set(roll, {
                rollNo: roll,
                name: rec?.name || roll,
                reason: 'CC NC Digital entry',
                count: 1,
              })
            }
          }
        }
        const ncStudents = [...ncStudentMap.values()]

        // An NC that nobody reduced still stands, so the section figure has to
        // include every carried NC, not only the ones recorded today.
        const outstandingNcCount = ncStudents.reduce(
          (sum, student) => sum + (Number(student.count) || 0),
          0
        )
        const recordedNcCount = doc?.ncCount ?? snc?.count ?? null
        const effectiveNcCount =
          recordedNcCount === null && outstandingNcCount === 0
            ? null
            : Math.max(Number(recordedNcCount) || 0, outstandingNcCount)
        const effectiveUpdatedInNe = Boolean(doc?.updatedInNe || snc?.updatedInNe)

        return {
          grade,
          section,
          label,
          teacher: teacherBySection.get(`${grade}:${section}`) || null,
          adminRows,
          rowCount: uploaded,
          pendingRows,
          teacherAcknowledged: acknowledged,
          acknowledgedAt:
            doc?.adminAcknowledgedAt || ackRow?.acknowledgedAt || ackRow?.handoverAt || null,
          acknowledgedBy: doc?.adminAcknowledgedBy || ackRow?.acknowledgedBy || null,
          ncCount: effectiveNcCount,
          updatedInNe: effectiveUpdatedInNe,
          ncStudents,
          attendance: {
            present: mine.filter((row) => row.attendance === 'present').length,
            absent: mine.filter((row) => row.attendance === 'absent').length,
            late: mine.filter((row) => row.attendance === 'late').length,
          },
          finalStatus: doc?.finalStatus || 'pending',
          finalAt: doc?.finalAt || null,
          finalBy: doc?.finalBy || null,
          finalNote: doc?.finalNote || null,
          ncDeducted: doc?.ncDeducted || 0,
          ncReducedRollNos: doc?.ncReducedRollNos || [],
          // Ready for the super admin once the class teacher has set a status
          // on every uploaded row.
          ready: uploaded > 0 && acknowledged,
        }
      })

      // Work first: sections the teacher has acknowledged but nobody approved yet.
      sectionRows.sort((a, b) => {
        const weight = (row) =>
          row.finalStatus === 'approved' ? 2 : row.ready ? 0 : 1
        return weight(a) - weight(b) || a.label.localeCompare(b.label)
      })

      res.json({
        date,
        sections: sectionRows,
        summary: {
          total: sectionRows.length,
          withUploads: sectionRows.filter((row) => row.rowCount > 0).length,
          ready: sectionRows.filter((row) => row.ready && row.finalStatus !== 'approved').length,
          approved: sectionRows.filter((row) => row.finalStatus === 'approved').length,
          ncDeducted: sectionRows.reduce((sum, row) => sum + (row.ncDeducted || 0), 0),
        },
      })
    })
  )

  router.post(
    '/superadmin/approve',
    api(async (req, res) => {
      const grade = req.body?.grade === 'PU2' ? 'PU2' : req.body?.grade === 'PU1' ? 'PU1' : null
      const section = String(req.body?.section || '').trim().toUpperCase()
      if (!grade || !section) throw httpError(400, 'Pick the section to approve.')
      const date = req.body?.date || todayIso()

      const doc = await EntrySection.findOne({ date, grade, section }).lean()
      if (doc?.finalStatus === 'approved') {
        throw httpError(400, `This section is already approved for ${date}.`)
      }

      const uploaded = await DailyRecord.countDocuments({
        date,
        grade,
        section,
        restrictionType: { $in: ['exit', 'entry'] },
      })
      if (uploaded === 0) {
        throw httpError(400, `Nothing was uploaded for this section on ${date}.`)
      }

      // The class teacher acknowledges the upload by setting a status on every
      // row; until then there is nothing final to approve.
      const pendingRows = await DailyRecord.countDocuments({
        date,
        grade,
        section,
        restrictionType: { $in: ['exit', 'entry'] },
        resolutionStatus: 'pending',
        handover: { $ne: true },
      })
      if (pendingRows > 0) {
        throw httpError(
          400,
          `The class teacher still has ${pendingRows} row(s) pending for this section.`
        )
      }

      // The super admin can forgive NCs student by student. A student may
      // carry more than one, so each entry names the student and the amount.
      const ncCount = doc?.ncCount ?? null
      const legacyRollNos = Array.isArray(req.body?.reduceRollNos) ? req.body.reduceRollNos : []
      const rawReductions = Array.isArray(req.body?.reduceNcs)
        ? req.body.reduceNcs
        : legacyRollNos.map((rollNo) => ({ rollNo, count: 1 }))

      const byRollNo = new Map()
      for (const entry of rawReductions) {
        const rollNo = String(entry?.rollNo || entry || '').trim().toUpperCase()
        const count = Math.floor(Number(entry?.count ?? 1))
        if (!rollNo || !Number.isFinite(count) || count < 1) continue
        byRollNo.set(rollNo, (byRollNo.get(rollNo) || 0) + count)
      }
      const reductions = [...byRollNo.entries()].map(([rollNo, count]) => ({ rollNo, count }))
      const reducedRollNos = reductions.map((item) => item.rollNo)
      let reduceCount = 0

      if (reductions.length) {
        // Every NC still standing counts, so a student whose NC came on an
        // earlier day can be forgiven here too.
        const [totals, sectionNc] = await Promise.all([
          outstandingNcs({ grade, section, upTo: date, rollNos: reducedRollNos }),
          SectionNc ? SectionNc.findOne({ date, grade, section }).lean() : null,
        ])
        const listedRolls = new Set(
          (sectionNc?.students || [])
            .map((roll) => String(roll || '').trim().toUpperCase())
            .filter(Boolean)
        )
        const availableFor = (rollNo) =>
          Math.max(
            Number(totals.get(rollNo)?.count) || 0,
            listedRolls.has(rollNo) ? 1 : 0
          )

        const missing = reducedRollNos.filter((rollNo) => availableFor(rollNo) < 1)
        if (missing.length) {
          throw httpError(400, `These students have no NC today: ${missing.join(', ')}.`)
        }
        for (const { rollNo, count } of reductions) {
          const available = availableFor(rollNo)
          if (count > available) {
            throw httpError(
              400,
              `${rollNo} has only ${available} NC(s), so ${count} cannot be reduced.`
            )
          }
        }
        reduceCount = reductions.reduce((sum, item) => sum + item.count, 0)

        for (const { rollNo, count } of reductions) {
          await reduceStudentNc({ date, grade, section, rollNo, count })
        }
      }

      const at = nowClock()
      const by = req.user?.email || 'Super Admin'
      const patch = {
        finalStatus: 'approved',
        finalAt: at,
        finalBy: by,
        finalNote: String(req.body?.note || '').trim() || null,
        ncDeducted: reduceCount,
        ncDeductedAt: reduceCount ? at : null,
        ncReducedRollNos: reducedRollNos,
      }
      if (reduceCount && ncCount !== null) {
        patch.ncCount = Math.max(0, ncCount - reduceCount)
      }

      await EntrySection.findOneAndUpdate(
        { date, grade, section },
        { $set: patch },
        { upsert: true, setDefaultsOnInsert: true }
      )

      await writeAudit(
        AuditLog,
        'Final approval',
        `${grade}/${section} approved for ${date}` +
          (reduceCount
            ? `: ${reduceCount} NC(s) reduced (${reductions
                .map((item) => (item.count > 1 ? `${item.rollNo} x${item.count}` : item.rollNo))
                .join(', ')})`
            : '')
      )

      res.json({
        ok: true,
        finalStatus: 'approved',
        finalAt: at,
        ncCount: patch.ncCount ?? ncCount,
        ncDeducted: reduceCount,
        ncReduced: reduceCount,
        ncReducedRollNos: reducedRollNos,
      })
    })
  )

  return router
}
