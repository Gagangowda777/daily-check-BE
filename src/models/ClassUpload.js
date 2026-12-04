import mongoose from 'mongoose'

// The class picture a class leader uploads after opening an announcement. One
// picture per announcement per class; a re-upload replaces the file in
// Cloudinary through a stable public id, so the admin desk always links the
// latest one.
const classUploadSchema = new mongoose.Schema(
  {
    date: { type: String, required: true, index: true }, // message day, YYYY-MM-DD
    batchId: { type: String, default: null, index: true }, // the whole send
    messageId: {
      type: mongoose.Schema.Types.ObjectId,
      required: true,
      index: true,
    }, // the leader's copy of the announcement
    title: { type: String, default: '' },
    // An announcement takes a class picture; a broadcast takes a screenshot
    // of the thread the leader forwarded it on, picked from the device.
    kind: {
      type: String,
      required: true,
      enum: ['picture', 'screenshot'],
      default: 'picture',
    },
    grade: { type: String, required: true, enum: ['PU1', 'PU2'] },
    section: { type: String, required: true },
    label: { type: String, required: true }, // "11A"
    // The first photo is kept here as the single link older screens read; a
    // class can send several photos for one announcement, all listed below.
    photoUrl: { type: String, required: true },
    photoPublicId: { type: String, required: true },
    photos: {
      type: [
        {
          url: { type: String, required: true },
          publicId: { type: String, required: true },
          bytes: { type: Number, default: 0 },
          uploadedAt: { type: Date, default: Date.now },
        },
      ],
      default: [],
    },
    // The class leader's own words about the photo they uploaded.
    note: { type: String, default: '' },
    bytes: { type: Number, default: 0 },
    uploadedBy: { type: String, default: null },
    uploadedByEmail: { type: String, default: null },
    uploadedAt: { type: Date, default: Date.now },
  },
  { timestamps: true }
)

classUploadSchema.index({ messageId: 1, grade: 1, section: 1 }, { unique: true })

export default mongoose.model('ClassUpload', classUploadSchema)
