import mongoose from 'mongoose'

// Broadcasts land in the class leader inbox. Opening the inbox is what marks
// a message read, so no acknowledge step is needed.
const leaderMessageSchema = new mongoose.Schema(
  {
    date: { type: String, required: true, index: true },
    grade: { type: String, required: true, enum: ['PU1', 'PU2'] },
    section: { type: String, required: true },
    title: { type: String, required: true },
    type: {
      type: String,
      required: true,
      enum: ['update', 'announcement', 'authorized-exit', 'broadcast'],
      default: 'broadcast',
    },
    target: { type: String, default: 'Whole School' },
    sender: { type: String, default: null }, // who sent it
    // Which dashboard sent it: admin broadcasts vs a class teacher's own note.
    fromRole: { type: String, enum: ['admin', 'teacher'], default: 'admin' },
    sentBy: { type: String, default: null }, // signed-in admin account email
    batchId: { type: String, default: null, index: true }, // one broadcast across sections
    // An announcement posted by the admin desk reaches each class as one of
    // these rows, so it lands in the leader's chat inbox like any message.
    announcementId: {
      type: mongoose.Schema.Types.ObjectId,
      default: null,
      index: true,
    },
    body: { type: String, default: null }, // message text
    // A voice update from the class teacher: stored clip and its length.
    audioUrl: { type: String, default: null },
    audioDuration: { type: Number, default: null },
    // An audio file the class teacher attached for the leader.
    attachmentUrl: { type: String, default: null },
    attachmentName: { type: String, default: null },
    attachmentDuration: { type: Number, default: null },
    // A photo the class teacher shared with the leader.
    imageUrl: { type: String, default: null },
    imageName: { type: String, default: null },
    // A document the class teacher shared with the leader.
    fileKey: { type: String, default: null },
    fileName: { type: String, default: null },
    fileMime: { type: String, default: null },
    fileSize: { type: Number, default: null },
    // Authorized exits name the students released and when.
    students: { type: [{ rollNo: String, name: String }], default: [] },
    exitTime: { type: String, default: null }, // HH:MM
    sentAt: { type: String, required: true }, // HH:MM
    seenAt: { type: String, default: null }, // HH:MM[:SS] when the leader opened it
    seenOn: { type: String, default: null }, // IST date of that view, YYYY-MM-DD
    seenStamp: { type: Date, default: null }, // exact moment of the first view
    seenBy: { type: String, default: null }, // class leader who read it
    seenByEmail: { type: String, default: null }, // the account that opened it
    // Older rows acknowledged explicitly; kept so their history still counts
    // as read in reports.
    acknowledgedAt: { type: String, default: null }, // HH:MM[:SS]
    acknowledgedBy: { type: String, default: null },
    actionTakenAt: { type: Date, default: null },
    actionTakenBy: { type: String, default: null },
    actionTakenByEmail: { type: String, default: null },
  },
  { timestamps: true }
)

leaderMessageSchema.index({ date: 1, grade: 1, section: 1 })

export default mongoose.model('LeaderMessage', leaderMessageSchema)
