/** A refusal written for the sender. Its message never holds the claim key or the link (C12). */
export class GiftError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "GiftError";
  }
}

/** The sender answered no at a confirmation. Nothing after that question ran. */
export class GiftCancelled extends GiftError {
  constructor(message: string) {
    super(message);
    this.name = "GiftCancelled";
  }
}
