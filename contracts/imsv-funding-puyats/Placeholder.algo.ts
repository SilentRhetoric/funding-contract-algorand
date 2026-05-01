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
  Global,
  Txn,
  abimethod,
  assert,
} from '@algorandfoundation/algorand-typescript';
import { classes } from 'polytype';
import { Ownable } from './roles/Ownable.algo';
import { Pausable } from './roles/Pausable.algo';

// Updatable and destroyable placeholder contract
export class Placeholder extends classes(Ownable, Pausable) {
  @abimethod({ onCreate: 'require', allowActions: 'NoOp' })
  public deploy(): void {
    this._transferOwnership(Txn.sender);
    this._pauser.value = Txn.sender;
  }

  @abimethod({ allowActions: 'UpdateApplication' })
  public update(): void {
    assert(Txn.sender === Global.creatorAddress, 'SENDER_NOT_ALLOWED');
  }

  @abimethod({ allowActions: 'DeleteApplication' })
  public destroy(): void {
    assert(Txn.sender === Global.creatorAddress, 'SENDER_NOT_ALLOWED');
  }
}
