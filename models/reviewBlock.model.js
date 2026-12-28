import mongoose from 'mongoose';

/**
 * A block on one identifier that stops a person writing reviews anywhere on the site.
 *
 * A guest is blocked on everything we can tie them to: their phone, their email, and a hash
 * of their IP. A registered user is additionally blocked on their user id. `identifier` is
 * unique, so blocking the same person twice just refreshes the reason.
 */
const reviewBlockSchema = new mongoose.Schema(
  {
    identifier: { type: String, required: true, unique: true, index: true },
    kind: { type: String, enum: ['phone', 'email', 'ip', 'user'], required: true },
    label: { type: String, trim: true, maxlength: 120, default: '' },
    reason: { type: String, trim: true, maxlength: 300, default: '' },
    sourceReview: { type: mongoose.Schema.Types.ObjectId, ref: 'Review', default: null },
    createdBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
  },
  { timestamps: true }
);

const ReviewBlock = mongoose.model('ReviewBlock', reviewBlockSchema);

export default ReviewBlock;
