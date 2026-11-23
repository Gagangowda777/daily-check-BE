import mongoose from 'mongoose'

// The photo or screenshot a class leader uploads as proof for a day whose
// Excel rows were purged after 30 days. One row per archived day per class, so
// a re-upload replaces that class's own file and no class can see another's.
const archivePhotoSchema = new mongoose.Schema(
  {
    date: { type: String, required: true, index: true }, // archived day, YYYY-MM-DD
    grade: { type: String, required: true, enum: ['PU1', 'PU2'] },
    section: { type: String, required: true },
    label: { type: String, required: true }, // "11A"
    // The first screenshot stays here for single-link screens; a class can add
    // several screenshots for the same archived day.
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
    bytes: { type: Number, default: 0 },
    uploadedBy: { type: String, default: null },
    uploadedByEmail: { type: String, default: null },
    uploadedAt: { type: Date, default: Date.now },
  },
  { timestamps: true }
)

archivePhotoSchema.index({ date: 1, grade: 1, section: 1 }, { unique: true })

export default mongoose.model('ArchivePhoto', archivePhotoSchema)
