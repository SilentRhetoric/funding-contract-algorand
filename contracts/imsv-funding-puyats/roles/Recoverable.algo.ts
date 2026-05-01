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
import type { uint64 } from '@algorandfoundation/algorand-typescript';
import {
  Account,
  Asset,
  Uint64,
  itxn,
} from '@algorandfoundation/algorand-typescript';
import { Ownable } from './Ownable.algo';

/**
 * Recoverable class, with the ability to recover assets sent to the contract by mistake.
 */
export class Recoverable extends Ownable {
  /**
   * Recover an asset sent to the contract by mistake. Only the owner can call this function.
   * @param asset Asset of the asset to recover. If 0, Algo will be recovered.
   * @param amount Amount of the asset to recover. If Algos, remember the minimum balance requirement.
   * @param recipient Address to send the recovered asset to.
   */
  public recoverAsset(asset: Asset, amount: uint64, recipient: Account): void {
    this.onlyOwner();

    if (asset.id) {
      itxn
        .assetTransfer({
          assetAmount: amount,
          assetReceiver: recipient,
          xferAsset: asset,
          fee: Uint64(0),
        })
        .submit();
    } else {
      itxn
        .payment({
          amount: amount,
          receiver: recipient,
          fee: Uint64(0),
        })
        .submit();
    }
  }
}
