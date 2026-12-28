import mongoose from 'mongoose';

/**
 * A product review written by a visitor — no account needed.
 *
 * Nothing here is public until an admin approves it: the product page only ever reads
 * `status: 'approved'`. `contact` is the visitor's phone or email, kept for the shop owner
 * and never returned by any public endpoint.
 */
const reviewSchema = new mongoose.Schema(
  {
    product: { type: mongoose.Schema.Types.ObjectId, ref: 'Product', required: true, index: true },
    name: { type: String, required: true, trim: true, maxlength: 60 },
    contact: { type: String, trim: true, maxlength: 120, default: '' },
    rating: { type: Number, required: true, min: 1, max: 5 },
    comment: { type: String, required: true, trim: true, maxlength: 1000 },
    // Set when the shop owner adds a review himself and names where the words came from
    // (for example a WhatsApp conversation). Shown on the product page next to the name.
    source: { type: String, default: '', trim: true, maxlength: 60 },
    // True when the shop owner added it from the dashboard instead of a visitor through the form.
    addedByAdmin: { type: Boolean, default: false },
    status: { type: String, enum: ['pending', 'approved', 'rejected'], default: 'pending', index: true },
    // sha256(ip|productId|user-agent): lets us keep one review per person per product
    // without storing the visitor's IP address.
    visitorHash: { type: String, default: '', index: true },
    // sha256(ip) alone: a block has to follow the visitor to every product, not just this one.
    ipHash: { type: String, default: '', index: true },
    // Set when the visitor happened to be signed in; lets a block follow the account.
    user: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
    moderatedAt: { type: Date, default: null },
    moderatedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
  },
  { timestamps: true }
);

reviewSchema.index({ product: 1, status: 1, createdAt: -1 });

const Review = mongoose.model('Review', reviewSchema);

export default Review;
