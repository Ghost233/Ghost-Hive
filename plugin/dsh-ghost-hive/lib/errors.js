export class HiveStoreError extends Error {
  constructor(code, message) {
    super(message)
    this.name = 'HiveStoreError'
    this.code = code
  }
}
