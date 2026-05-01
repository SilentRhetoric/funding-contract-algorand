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
  Uint64,
  abimethod,
  itxn,
} from '@algorandfoundation/algorand-typescript';

export class ControlledAddress extends Contract {
  /**
   * Create a new account, rekeying it to the caller application address
   * @returns New account address
   */
  @abimethod({ onCreate: 'require', allowActions: 'DeleteApplication' })
  public new(): Account {
    itxn
      .payment({
        receiver: Global.currentApplicationAddress,
        amount: Uint64(0),
        rekeyTo: Global.callerApplicationAddress,
        fee: Uint64(0),
      })
      .submit();

    return Global.currentApplicationAddress;
  }
}
