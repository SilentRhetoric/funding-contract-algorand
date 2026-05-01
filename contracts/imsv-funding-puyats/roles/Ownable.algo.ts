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
  abimethod,
  assert,
  emit,
} from '@algorandfoundation/algorand-typescript';

type OwnershipTransferred = {
  previousOwner: Account;
  newOwner: Account;
};

export class Ownable extends Contract {
  // Owner of the contract
  _owner = GlobalState<Account>({ key: '_owner' });

  // ========== Access Checks ==========
  protected onlyOwner(): void {
    assert(Txn.sender === this._owner.value, 'SENDER_NOT_ALLOWED');
  }

  protected isOwner(): boolean {
    return Txn.sender === this._owner.value;
  }

  // ========== Read Only ==========
  @abimethod({ readonly: true })
  public owner(): Account {
    return this._owner.value;
  }

  // ========== Internal Utils ==========
  protected _transferOwnership(newOwner: Account): void {
    const previousOwner = this._owner.hasValue ? this._owner.value : Global.zeroAddress;
    this._owner.value = newOwner;

    emit<OwnershipTransferred>('OwnershipTransferred', {
      previousOwner,
      newOwner,
    });
  }

  // ========== External Functions ==========
  public transferOwnership(newOwner: Account): void {
    this.onlyOwner();
    this._transferOwnership(newOwner);
  }
}
