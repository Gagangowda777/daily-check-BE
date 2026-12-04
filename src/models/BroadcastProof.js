import mongoose from 'mongoose'

// The broadcast proof a class leader uploads every school day: one photo and
// one screenshot of the broadcast thread. One row per class per day, so a
// re-upload replaces that class's own file and no class can see another's.
// The files live in Cloudinary and are deleted after 30 days, while the
// broadcast message itself stays.
const proofSlotSchema = new mongoose.Schema(
  {
    url: { type: String, required: true },
    publicId: { type: String, required: true },
    bytes: { type: Number, default: 0 },
    at: { type: Date, default: Date.now },
    by: { type: String, default: null },
  },
  { _id: false }
)

const broadcastProofSchema = new mongoose.Schema(
  {
    date: { type: String, required: true, index: true }, // proof day, YYYY-MM-DD
    grade: { type: String, required: true, enum: ['PU1', 'PU2'] },
    section: { type: String, required: true },
    label: { type: String, required: true }, // "11A"
    photo: { type: proofSlotSchema, default: null },
    screenshot: { type: proofSlotSchema, default: null },
    uploadedBy: { type: String, default: null },
    uploadedByEmail: { type: String, default: null },
  },
  { timestamps: true }
)

broadcastProofSchema.index({ date: 1, grade: 1, section: 1 }, { unique: true })

export default mongoose.model('BroadcastProof', broadcastProofSchema)
