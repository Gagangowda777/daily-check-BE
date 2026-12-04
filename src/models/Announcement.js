import mongoose from 'mongoose'

// A board post: an announcement or a broadcast. The admin desk writes the
// title and description, and the class leader attaches the proof later, so the
// image fields stay empty until somebody uploads one. An announcement is
// proved with a class picture and a broadcast with a screenshot, both kept in
// ClassUpload. The image itself lives in Cloudinary; only the address and who
// posted it are kept here.
const announcementSchema = new mongoose.Schema(
  {
    kind: {
      type: String,
      required: true,
      enum: ['announcement', 'broadcast'],
      default: 'announcement',
      index: true,
    },
    title: { type: String, default: '', trim: true },
    caption: { type: String, default: '', trim: true }, // the description
    photoUrl: { type: String, default: null },
    photoPublicId: { type: String, default: null },
    authorRole: {
      type: String,
      required: true,
      enum: ['admin', 'superadmin', 'teacher', 'leader'],
    },
    authorName: { type: String, required: true },
    authorEmail: { type: String, default: null },
    context: { type: String, default: null }, // e.g. "11A · Class Leader"
    // Who has opened the photo, as "role:email" so one dashboard opening it
    // never marks it seen for another.
    viewedBy: { type: [String], default: [] },
    // Which class opened it and when, so the admin desk can track the board
    // class by class instead of only per account.
    classViews: {
      type: [{ label: String, at: Date }],
      default: [],
    },
  },
  { timestamps: true }
)

announcementSchema.index({ kind: 1, createdAt: -1 })

export default mongoose.model('Announcement', announcementSchema)
