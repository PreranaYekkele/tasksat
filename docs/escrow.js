/* Browser simulation of the field_order Solana program (program/programs/field_order/src/lib.rs).
 * Same instructions, same checks, same error messages. Balances are in SOL.
 */
(function () {
  "use strict";

  const DAY = 24 * 60 * 60;
  const PRICE = 0.05;
  const RENT = 0.0028;           // rent-exempt deposit for the 274-byte Order account (approx.)
  const FEE = 0.000005;          // network fee per transaction (5,000 lamports)
  const REVIEW_SECONDS = DAY;    // same as REVIEW_SECONDS in lib.rs
  const DEADLINE_AFTER = 2 * DAY;

  const ERR = {
    DeadlineInPast: "The deadline must be in the future",
    AlreadyDelivered: "This order was already delivered",
    DeadlinePassed: "The delivery deadline has passed",
    NotDelivered: "Nothing has been delivered yet",
    StillInReview: "The customer is still reviewing the delivery",
    DeadlineNotReached: "The deadline has not passed yet",
  };

  function fresh() {
    return {
      now: 0,
      balances: { customer: 1.0, order: 0, provider: 0.2 },
      order: null, // mirrors the on-chain Order account while it exists
      closed: null,
    };
  }

  class ProgramError extends Error {
    constructor(code) { super(ERR[code] || code); this.code = ERR[code] ? code : null; }
  }

  function require(cond, code) { if (!cond) throw new ProgramError(code); }

  /** Each instruction returns a short description of what happened, or throws ProgramError. */
  const instructions = {
    place_order(s, { fieldHash }) {
      require(!s.order, "An order is already open. Reset to start again.");
      require(fieldHash, "Draw or load a field first, so its fingerprint can be stored.");
      const deadline = s.now + DEADLINE_AFTER;
      require(deadline > s.now, "DeadlineInPast");
      s.balances.customer -= PRICE + RENT + FEE;
      s.balances.order += PRICE + RENT;
      s.order = {
        status: "Open", fieldHash, price: PRICE, deadline,
        resultHash: null, resultUri: "", deliveredAt: null,
      };
      return `place_order: ${PRICE} SOL locked in the order account (plus a ${RENT} SOL storage deposit).`;
    },

    deliver(s, { resultHash }) {
      const o = s.order;
      require(o, "No open order.");
      require(resultHash, "Compute the NDVI map first (step 2), so there is something to deliver.");
      require(o.status === "Open", "AlreadyDelivered");
      require(s.now <= o.deadline, "DeadlinePassed");
      s.balances.provider -= FEE;
      o.status = "Delivered";
      o.resultHash = resultHash;
      o.resultUri = "https://example.com/orders/1/ndvi.tif";
      o.deliveredAt = s.now;
      return "deliver: provider stored the NDVI fingerprint and download link on-chain.";
    },

    accept(s) {
      const o = s.order;
      require(o, "No open order.");
      require(o.status === "Delivered", "NotDelivered");
      s.balances.customer -= FEE;
      s.balances.provider += s.balances.order; // close = provider
      s.balances.order = 0;
      s.closed = "Paid to provider";
      s.order = null;
      return "accept: order account closed, everything inside went to the provider.";
    },

    claim(s) {
      const o = s.order;
      require(o, "No open order.");
      require(o.status === "Delivered", "NotDelivered");
      require(s.now > o.deliveredAt + REVIEW_SECONDS, "StillInReview");
      s.balances.provider += s.balances.order - FEE;
      s.balances.order = 0;
      s.closed = "Claimed by provider";
      s.order = null;
      return "claim: customer stayed silent past the review window, provider was paid.";
    },

    refund(s) {
      const o = s.order;
      require(o, "No open order.");
      require(o.status === "Open", "AlreadyDelivered");
      require(s.now > o.deadline, "DeadlineNotReached");
      s.balances.customer += s.balances.order - FEE;
      s.balances.order = 0;
      s.closed = "Refunded to customer";
      s.order = null;
      return "refund: nothing was delivered before the deadline, customer got the money back.";
    },
  };

  window.TaskSatEscrow = { fresh, instructions, ProgramError, DAY, PRICE };
})();
