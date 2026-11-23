import mongoose from 'mongoose'

// Direct messages between dashboards: a class teacher can message the class
// leader, the admin or every desk; a class leader can message the class
// teacher; transport and gate receive admin broadcasts here. Section-scoped
// messages carry grade + section so only that section's inbox sees them.
const inboxMessageSchema = new mongoose.Schema(
  {
    date: { type: String, required: true, index: true }, // YYYY-MM-DD
    title: { type: String, required: true, trim: true },
    // Empty for a voice-only message; text messages are validated in the route.
    body: { type: String, default: '', trim: true },
    fromRole: {
      type: String,
      required: true,
      enum: ['admin', 'superadmin', 'teacher', 'leader', 'transport', 'gate'],
    },
    fromName: { type: String, required: true },
    fromEmail: { type: String, default: null },
    fromContext: { type: String, default: null }, // e.g. "11A · Class Teacher"
    toRole: {
      type: String,
      required: true,
      enum: ['ADMIN', 'SUPERADMIN', 'TEACHER', 'LEADER', 'TRANSPORT', 'GATE', 'ALL'],
      index: true,
    },
    grade: { type: String, default: null }, // only for TEACHER / LEADER targets
    section: { type: String, default: null },
    // Sent to every dashboard's group chat. Each role keeps its own copy for
    // read tracking; the flag lets the UI show them as one group conversation.
    toAll: { type: Boolean, default: false },
    // A recorded voice message: the stored file and its length in seconds.
    audioUrl: { type: String, default: null },
    audioDuration: { type: Number, default: null },
    // An audio file chosen from the device, kept apart from voice recordings.
    attachmentUrl: { type: String, default: null },
    attachmentName: { type: String, default: null },
    attachmentDuration: { type: Number, default: null },
    // A photo shared in the chat, separate from files and voice recordings.
    imageUrl: { type: String, default: null },
    imageName: { type: String, default: null },
    // A document shared in the chat. Only the stored reference and metadata
    // live here; the file body stays in object storage.
    fileKey: { type: String, default: null, index: true },
    fileName: { type: String, default: null },
    fileMime: { type: String, default: null },
    fileSize: { type: Number, default: null },
    sentAt: { type: String, required: true }, // HH:MM in IST
    readAt: { type: String, default: null }, // HH:MM, null = unread
    readBy: { type: String, default: null },
  },
  { timestamps: true }
)

inboxMessageSchema.index({ date: 1, toRole: 1 })
inboxMessageSchema.index({ date: 1, toRole: 1, grade: 1, section: 1 })

export default mongoose.model('InboxMessage', inboxMessageSchema)
