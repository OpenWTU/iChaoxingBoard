export class ManualRequired extends Error {
  constructor(message: string) { super(message); this.name = 'ManualRequired'; }
}

export class AwaitingSubmit extends Error {
  constructor(message: string) { super(message); this.name = 'AwaitingSubmit'; }
}
