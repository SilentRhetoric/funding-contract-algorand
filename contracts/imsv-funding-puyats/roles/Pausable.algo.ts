/*
 * MIT License
 *
 * Copyright (c) 2024 Algorand Foundation
 *
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software and associated documentation files (the "Software"), to deal
 * in the Software without restriction, including without limitation the rights
 * to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 * copies of the Software, and to permit persons to whom the Software is
 * furnished to do so, subject to the following conditions:
 *
 * The above copyright notice and this permission notice shall be included in all
 * copies or substantial portions of the Software.
 */
import {
  Account,
  Contract,
  Global,
  GlobalState,
  Txn,
  assert,
  emit,
} from '@algorandfoundation/algorand-typescript';

type Pause = { sender: Account };
type Unpause = { sender: Account };
type PauserChanged = { newAddress: Account };

export class Pausable extends Contract {
  // ============ State Variables ============
  _pauser = GlobalState<Account>({ key: '_pauser' });

  paused = GlobalState<boolean>({ key: 'paused' });

  // ============ Access Checks ============
  protected whenNotPaused(): void {
    assert(!this.paused.value, 'CONTRACT_PAUSED');
  }

  protected onlyPauser(): void {
    assert(Txn.sender === this._pauser.value, 'SENDER_NOT_ALLOWED');
  }

  // ============ Read Only ============
  public pauser(): Account {
    return this._pauser.value;
  }

  // ============ External Functions ============
  public pause(): void {
    this.onlyPauser();

    this.paused.value = true;
    emit<Pause>('Pause', { sender: Txn.sender });
  }

  public unpause(): void {
    this.onlyPauser();

    this.paused.value = false;
    emit<Unpause>('Unpause', { sender: Txn.sender });
  }

  public updatePauser(_newPauser: Account): void {
    this.onlyPauser();

    assert(_newPauser !== Global.zeroAddress);
    this._pauser.value = _newPauser;
    emit<PauserChanged>('PauserChanged', { newAddress: this._pauser.value });
  }
}
