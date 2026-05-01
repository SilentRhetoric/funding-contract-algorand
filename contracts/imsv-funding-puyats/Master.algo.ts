/*
 * Copyright (c) 2024 Immersve. All rights reserved.
 */
import type { bytes, gtxn, uint64 } from '@algorandfoundation/algorand-typescript';
import {
  Account,
  Asset,
  Box,
  BoxMap,
  Bytes,
  Global,
  GlobalState,
  Txn,
  Uint64,
  abimethod,
  arc4,
  assert,
  assertMatch,
  clone,
  emit,
  ensureBudget,
  itxn,
  op,
} from '@algorandfoundation/algorand-typescript';
import { classes } from 'polytype';
import { ControlledAddress } from './ControlledAddress.algo';
import { Ownable } from './roles/Ownable.algo';
import { Pausable } from './roles/Pausable.algo';

// In Progress Card Fund
type CardFundSetup = {
  partnerChannel: Account;
  reference: string;
};

// In Progress Partner Channel
type PartnerChannelSetup = {
  partnerChannelName: string;
};

// Active Card Fund
type CardFundData = {
  partnerChannel: Account;
  owner: Account;
  address: Account;
  paymentNonce: uint64;
  withdrawalNonce: uint64;
  reference: string;
};

// Active Partner Channel
type PartnerChannelData = {
  partnerChannelName: string;
  owner: Account;
  address: Account;
};

// Active Partner Channel + Card Fund Owner (composite key)
type PartnerCardFundData = {
  partnerChannel: Account;
  cardFundOwner: Account;
};

// Per-account in-progress setup keys
type CardFundSetupKey = {
  owner: Account;
  cardFund: Account;
};

type PartnerChannelSetupKey = {
  owner: Account;
  partnerChannel: Account;
};

type WithdrawalKey = {
  owner: Account;
  cardFund: Account;
};

// Withdrawal request for an amount of an asset, where the timestamp indicates the earliest it can be made
type PermissionlessWithdrawalRequest = {
  cardFund: Account;
  asset: Asset;
  amount: uint64;
  createdAt: uint64;
  nonce: uint64;
};

type ApprovedWithdrawalRequest = {
  cardFund: Account;
  recipient: Account;
  asset: Asset;
  amount: uint64;
  expiresAt: uint64;
  nonce: uint64;
  genesisHash: bytes;
};

// ============ Event Types ============
type PartnerChannelCreatedEvent = {
  partnerChannel: Account;
  partnerChannelName: string;
};

type PartnerChannelClosedEvent = {
  partnerChannel: Account;
  partnerChannelName: string;
};

type CardFundCreatedEvent = {
  cardFundOwner: Account;
  cardFund: Account;
  partnerChannel: Account;
  reference: string;
};

type CardFundClosedEvent = {
  cardFundOwner: Account;
  cardFund: Account;
  partnerChannel: Account;
  reference: string;
};

type CardFundAssetEnabledEvent = {
  cardFund: Account;
  asset: Asset;
};

type CardFundAssetDisabledEvent = {
  cardFund: Account;
  asset: Asset;
};

type AssetAllowlistAddedEvent = {
  asset: Asset;
};

type AssetAllowlistRemovedEvent = {
  asset: Asset;
};

type DebitEvent = {
  card: Account;
  asset: Asset;
  amount: uint64;
  nonce: uint64;
  reference: string;
};

type RefundEvent = {
  card: Account;
  asset: Asset;
  amount: uint64;
  nonce: uint64;
  reference: string;
};

type SettlementAddressChangedEvent = {
  oldSettlementAddress: Account;
  newSettlementAddress: Account;
};

type SettlementEvent = {
  recipient: Account;
  asset: Asset;
  amount: uint64;
  nonce: uint64;
};

type WithdrawalRequestEvent = {
  cardFund: Account;
  recipient: Account;
  asset: Asset;
  amount: uint64;
  createdAt: uint64;
  nonce: uint64;
};

type WithdrawalRequestCancelledEvent = {
  cardFund: Account;
  recipient: Account;
  asset: Asset;
  amount: uint64;
  createdAt: uint64;
  nonce: uint64;
};

type WithdrawalEvent = {
  cardFund: Account;
  recipient: Account;
  asset: Asset;
  amount: uint64;
  createdAt: uint64;
  expiresAt: uint64;
  nonce: uint64;
  type: string;
};

const MaxPartnerChannelNameLength: uint64 = Uint64(32);
// maximum size of local state key value pair is 128 bytes
const MaxCardFundReferenceLength: uint64 = Uint64(62);
const WithdrawalTypeApproved = 'approved';
const WithdrawalTypePermissionLess = 'permissionless';

export class Master extends classes(Ownable, Pausable) {
  // ========== Storage ==========
  // Card Funds — in-progress setups (was LocalStateMap, now BoxMap with composite key)
  cardFundsSetup = BoxMap<CardFundSetupKey, CardFundSetup>({ keyPrefix: 'cfs' });

  cardFunds = BoxMap<Account, CardFundData>({ keyPrefix: 'cf' });

  cardFundsActiveCount = GlobalState<uint64>({ key: 'cfac' });

  // Partner Channels — in-progress setups
  partnerChannelsSetup = BoxMap<PartnerChannelSetupKey, PartnerChannelSetup>({ keyPrefix: 'pcs' });

  partnerChannels = BoxMap<Account, PartnerChannelData>({ keyPrefix: 'pc' });

  // Map keyed by (partner channel address, card fund owner address) to the card fund address.
  partnerCardFundOwner = BoxMap<PartnerCardFundData, Account>({ keyPrefix: 'co' });

  partnerChannelsActiveCount = GlobalState<uint64>({ key: 'pcac' });

  // Seconds to wait
  withdrawalWaitTime = GlobalState<uint64>({ key: 'wwt' });

  // Withdrawal requests (was LocalStateMap, now BoxMap with composite key)
  withdrawals = BoxMap<WithdrawalKey, PermissionlessWithdrawalRequest>({ keyPrefix: 'wr' });

  // Settlement nonce
  settlementNonce = GlobalState<uint64>({ key: 'sn' });

  // Settlement address per asset
  settlementAddress = BoxMap<Asset, Account>({ keyPrefix: 'sa' });

  // Settler role address
  settlerRoleAddress = GlobalState<Account>({ key: 'ra' });

  // ========== Internal Access Checks ==========
  protected onlySettler(): void {
    assert(Txn.sender === this.settlerRoleAddress.value, 'SENDER_NOT_ALLOWED');
  }

  /**
   * Find an active card fund address by partner channel and card fund owner.
   * This will not return card funds that have not completed the deployment process.
   */
  public getCardFundByPartner(partnerChannel: Account, cardFundOwner: Account): Account {
    const key: PartnerCardFundData = { partnerChannel, cardFundOwner };
    assert(this.partnerCardFundOwner(key).exists, 'CARD_FUND_NOT_FOUND');
    return this.partnerCardFundOwner(key).value;
  }

  // ========== Internal Utils ==========
  /**
   * Check if the current transaction sender is the Card Fund holder/owner.
   */
  private isCardFundOwner(cardFund: Account): boolean {
    assert(this.cardFunds(cardFund).exists, 'CARD_FUND_NOT_FOUND');
    return this.cardFunds(cardFund).value.owner === Txn.sender;
  }

  /**
   * Opt-in a Card Fund into an asset. Minimum balance requirement must be met prior to calling this function.
   */
  private cardFundAssetOptIn(cardFund: Account, asset: Asset): void {
    // Only proceed if the master allowlist accepts it
    assert(Global.currentApplicationAddress.isOptedIn(asset), 'ASSET_NOT_OPTED_IN');

    itxn
      .assetTransfer({
        sender: cardFund,
        assetReceiver: cardFund,
        xferAsset: asset,
        assetAmount: Uint64(0),
        fee: Uint64(0),
      })
      .submit();

    emit<CardFundAssetEnabledEvent>('CardFundAssetEnabled', { cardFund, asset });
  }

  private cardFundAssetCloseOut(cardFund: Account, asset: Asset): void {
    itxn
      .assetTransfer({
        sender: cardFund,
        assetReceiver: cardFund,
        assetCloseTo: cardFund,
        xferAsset: asset,
        assetAmount: Uint64(0),
        fee: Uint64(0),
      })
      .submit();

    itxn
      .payment({
        sender: cardFund,
        receiver: Txn.sender,
        amount: this.getCardFundAssetMbr(),
        fee: Uint64(0),
      })
      .submit();

    emit<CardFundAssetDisabledEvent>('CardFundAssetDisabled', { cardFund, asset });
  }

  private withdrawFunds(
    cardFund: Account,
    asset: Asset,
    amount: uint64,
    timestamp: uint64,
    nonce: uint64,
    withdrawalType: string,
  ): void {
    // if amount is zero, we skip the asset transfer
    if (amount > 0) {
      itxn
        .assetTransfer({
          sender: cardFund,
          assetReceiver: Txn.sender,
          xferAsset: asset,
          assetAmount: amount,
          fee: Uint64(0),
        })
        .submit();
    }

    // Emit withdrawal event
    emit<WithdrawalEvent>('Withdrawal', {
      cardFund,
      recipient: Txn.sender,
      asset,
      amount,
      createdAt: withdrawalType === WithdrawalTypePermissionLess ? timestamp : Uint64(0),
      expiresAt: withdrawalType === WithdrawalTypeApproved ? timestamp : Uint64(0),
      nonce,
      type: withdrawalType,
    });

    const cardFundData = clone(this.cardFunds(cardFund).value);
    cardFundData.withdrawalNonce = nonce;
    this.cardFunds(cardFund).value = clone(cardFundData);
  }

  private updateSettlementAddress(asset: Asset, newSettlementAddress: Account): void {
    const oldSettlementAddress = this.settlementAddress(asset).exists
      ? this.settlementAddress(asset).value
      : Global.zeroAddress;
    this.settlementAddress(asset).value = newSettlementAddress;

    emit<SettlementAddressChangedEvent>('SettlementAddressChanged', {
      oldSettlementAddress,
      newSettlementAddress,
    });
  }

  // ========== External Methods ==========
  /**
   * Deploy the master contract, setting the owner as provided.
   */
  @abimethod({ onCreate: 'require', allowActions: 'NoOp' })
  public deploy(owner: Account): Account {
    this._transferOwnership(owner);
    this._pauser.value = Txn.sender;

    return Global.currentApplicationAddress;
  }

  /**
   * Allows the owner to update the smart contract.
   */
  @abimethod({ allowActions: 'UpdateApplication' })
  public update(): void {
    this.onlyOwner();
  }

  /**
   * Destroy the smart contract, sending all Algo to the owner account.
   * Can only be done if there are no active card funds or partner channels.
   */
  @abimethod({ allowActions: 'DeleteApplication' })
  public destroy(): void {
    this.onlyOwner();

    // There must not be any active card fund
    assert(!this.cardFundsActiveCount.value, 'CARDFUNDS_STILL_ACTIVE');
    // There must not be any active partner channels
    assert(!this.partnerChannelsActiveCount.value, 'PARTNERCHANNELS_STILL_ACTIVE');

    itxn
      .payment({
        receiver: Global.currentApplicationAddress,
        amount: Uint64(0),
        closeRemainderTo: this._owner.value,
        fee: Uint64(0),
      })
      .submit();
  }

  // ===== Owner Methods =====
  /**
   * Set the number of seconds a withdrawal request must wait until being withdrawn.
   */
  public setWithdrawalTimeout(seconds: uint64): void {
    this.onlyOwner();

    this.withdrawalWaitTime.value = seconds;
  }

  /**
   * Retrieves the minimum balance requirement for creating a partner channel account.
   */
  public getPartnerChannelBoxMbr(partnerChannelName: string): uint64 {
    const nameLen: uint64 = Bytes(partnerChannelName).length;
    // Partner Channel Data Box Cost:
    // 2500 + 400 * ((Prefix + Address) + (ABIHead + Address + Address + (ABI encoded partnerChannelName)))
    return Uint64(2500) + Uint64(400) * (Uint64(2 + 32) + (Uint64(2 + 32 + 32) + (Uint64(2) + nameLen)));
  }

  /**
   * Deploys a new partner channel account and associates it with the provided partner channel name.
   * This account is not yet active and requires the partner channel owner to complete the setup.
   */
  @abimethod({ allowActions: ['NoOp', 'OptIn'] })
  public partnerChannelDeployInit(mbr: gtxn.PaymentTxn, partnerChannelName: string): Account {
    assertMatch(mbr, {
      receiver: Global.currentApplicationAddress,
      amount: Global.minBalance,
    });

    // Compile and deploy a new ControlledAddress account
    const compiled = arc4.compileArc4(ControlledAddress);
    const partnerChannelAddr = arc4.abiCall({
      method: compiled.call.new,
      onCompletion: 'DeleteApplication',
    }).returnValue;

    // Fund the account with a minimum balance
    itxn
      .payment({
        receiver: partnerChannelAddr,
        amount: Global.minBalance,
        fee: Uint64(0),
      })
      .submit();

    // Check the partner channel name length
    const nameLen: uint64 = Bytes(partnerChannelName).length;
    assert(nameLen <= MaxPartnerChannelNameLength, 'PARTNER_CHANNEL_NAME_TOO_LONG');

    // Store the partner channel setup data keyed by (sender, partnerChannelAddr)
    const partnerChannelData: PartnerChannelSetup = { partnerChannelName };
    const setupKey: PartnerChannelSetupKey = { owner: Txn.sender, partnerChannel: partnerChannelAddr };
    this.partnerChannelsSetup(setupKey).value = clone(partnerChannelData);

    return partnerChannelAddr;
  }

  /**
   * Completes the creation of a partner channel account.
   * Only the initiator of the partner channel account can complete this process.
   */
  @abimethod({ allowActions: ['NoOp', 'CloseOut'] })
  public partnerChannelDeployComplete(mbr: gtxn.PaymentTxn, partnerChannelAddr: Account): Account {
    const setupKey: PartnerChannelSetupKey = { owner: Txn.sender, partnerChannel: partnerChannelAddr };
    assert(this.partnerChannelsSetup(setupKey).exists, 'PARTNER_CHANNEL_NOT_FOUND');

    const partnerChannelSetup = clone(this.partnerChannelsSetup(setupKey).value);

    assertMatch(mbr, {
      receiver: Global.currentApplicationAddress,
      amount: this.getPartnerChannelBoxMbr(partnerChannelSetup.partnerChannelName),
    });

    // Sanity check. Make sure the partner channel address is still controlled by the current application.
    assert(partnerChannelAddr.authAddress === Global.currentApplicationAddress, 'INVALID_PARTNER_ADDRESS');

    // Store the partner channel data in the box
    const partnerChannelData: PartnerChannelData = {
      partnerChannelName: partnerChannelSetup.partnerChannelName,
      owner: Txn.sender,
      address: partnerChannelAddr,
    };
    this.partnerChannels(partnerChannelAddr).value = clone(partnerChannelData);

    // Delete the partner channel setup data
    this.partnerChannelsSetup(setupKey).delete();

    // Increment active partner channels
    this.partnerChannelsActiveCount.value = this.partnerChannelsActiveCount.value + Uint64(1);

    emit<PartnerChannelCreatedEvent>('PartnerChannelCreated', {
      partnerChannel: partnerChannelAddr,
      partnerChannelName: partnerChannelData.partnerChannelName,
    });

    return partnerChannelAddr;
  }

  /**
   * Close partner channel account. This permanently removes the rekey and deletes the account from the ledger.
   */
  public partnerChannelClose(partnerChannel: Account): void {
    assert(this.partnerChannels(partnerChannel).exists, 'PARTNER_CHANNEL_NOT_FOUND');
    const partnerChannelData = clone(this.partnerChannels(partnerChannel).value);
    const partnerChannelName = partnerChannelData.partnerChannelName;
    // only partner channel owner can close it
    assert(partnerChannelData.owner === Txn.sender, 'SENDER_NOT_ALLOWED');

    itxn
      .payment({
        sender: partnerChannel,
        receiver: partnerChannel,
        amount: Uint64(0),
        closeRemainderTo: Txn.sender,
        fee: Uint64(0),
      })
      .submit();

    const boxCost = this.getPartnerChannelBoxMbr(partnerChannelData.partnerChannelName);

    itxn
      .payment({
        receiver: Txn.sender,
        amount: boxCost,
        fee: Uint64(0),
      })
      .submit();

    // Delete the partner channel from the box
    this.partnerChannels(partnerChannel).delete();

    // Decrement active partner channels
    this.partnerChannelsActiveCount.value = this.partnerChannelsActiveCount.value - Uint64(1);

    emit<PartnerChannelClosedEvent>('PartnerChannelClosed', {
      partnerChannel,
      partnerChannelName,
    });
  }

  /**
   * Retrieves the minimum balance requirement for creating a card fund account.
   */
  public getCardFundBoxMbr(reference: string): uint64 {
    const refLen: uint64 = Bytes(reference).length;
    // Card Fund Data Box Cost:
    // 2500 + 400 * ((Prefix + Address) + ((partnerChannel + owner + address + nonce + withdrawalNonce + (ABIHead + (ABI encoded reference)))))
    const cardFundDataBoxCost: uint64 =
      Uint64(2500) + Uint64(400) * (Uint64(2 + 32) + (Uint64(32 + 32 + 32 + 8 + 8) + (Uint64(2) + (Uint64(2) + refLen))));
    // Partner Card Fund Owner Box Cost:
    // 2500 + 400 * ((Prefix + composite key(64 bytes)) + (cardFundAddress))
    const partnerCardFundOwnerBoxCost: uint64 = Uint64(2500) + Uint64(400) * Uint64(2 + 64 + 32);

    return cardFundDataBoxCost + partnerCardFundOwnerBoxCost;
  }

  /**
   * Deploys a new card fund account and associates it with the provided partner channel.
   */
  @abimethod({ allowActions: ['NoOp', 'OptIn'] })
  public cardFundDeployInit(
    accountMbr: gtxn.PaymentTxn,
    partnerChannel: Account,
    asset: Asset,
    reference: string,
  ): Account {
    assert(this.partnerChannels(partnerChannel).exists, 'PARTNER_CHANNEL_NOT_FOUND');

    const refLen: uint64 = Bytes(reference).length;
    assert(refLen <= MaxCardFundReferenceLength, 'CARD_FUND_REFERENCE_TOO_LONG');

    // Only a single partner channel card fund is allowed per account
    const partnerKey: PartnerCardFundData = { partnerChannel, cardFundOwner: Txn.sender };
    assert(!this.partnerCardFundOwner(partnerKey).exists, 'CARD_FUND_ALREADY_EXISTS');

    const assetMbr: uint64 = asset.id ? Global.assetOptInMinBalance : Uint64(0);
    assertMatch(accountMbr, {
      receiver: Global.currentApplicationAddress,
      amount: Global.minBalance + assetMbr,
    });

    // Create a new account
    const compiled = arc4.compileArc4(ControlledAddress);
    const cardFundAddr = arc4.abiCall({
      method: compiled.call.new,
      onCompletion: 'DeleteApplication',
    }).returnValue;

    // Fund the account with a minimum balance
    itxn
      .payment({
        receiver: cardFundAddr,
        amount: Global.minBalance + assetMbr,
        fee: Uint64(0),
      })
      .submit();

    // Opt-in to the asset if provided
    if (asset.id) {
      this.cardFundAssetOptIn(cardFundAddr, asset);
    }

    // Store the card fund setup data
    const cardFundSetupData: CardFundSetup = { partnerChannel, reference };
    const setupKey: CardFundSetupKey = { owner: Txn.sender, cardFund: cardFundAddr };
    this.cardFundsSetup(setupKey).value = clone(cardFundSetupData);

    return cardFundAddr;
  }

  /**
   * Completes the creation of a card fund account.
   */
  @abimethod({ allowActions: ['NoOp', 'CloseOut'] })
  public cardFundDeployComplete(boxMbr: gtxn.PaymentTxn, cardFundAddr: Account): Account {
    const setupKey: CardFundSetupKey = { owner: Txn.sender, cardFund: cardFundAddr };
    assert(this.cardFundsSetup(setupKey).exists, 'CARD_FUND_NOT_FOUND');

    const cardFundSetup = clone(this.cardFundsSetup(setupKey).value);

    // Only a single partner channel card fund is allowed per user
    const partnerKey: PartnerCardFundData = {
      partnerChannel: cardFundSetup.partnerChannel,
      cardFundOwner: Txn.sender,
    };
    assert(!this.partnerCardFundOwner(partnerKey).exists, 'CARD_FUND_ALREADY_EXISTS');

    assertMatch(boxMbr, {
      receiver: Global.currentApplicationAddress,
      amount: this.getCardFundBoxMbr(cardFundSetup.reference),
    });

    // Sanity check. Make sure the card fund address is still controlled by the current application.
    assert(cardFundAddr.authAddress === Global.currentApplicationAddress, 'INVALID_CARD_ADDRESS');

    const cardFundData: CardFundData = {
      partnerChannel: cardFundSetup.partnerChannel,
      reference: cardFundSetup.reference,
      owner: Txn.sender,
      address: cardFundAddr,
      paymentNonce: Uint64(0),
      withdrawalNonce: Uint64(0),
    };

    // Store new card fund
    this.cardFunds(cardFundAddr).value = clone(cardFundData);

    // Increment active card funds
    this.cardFundsActiveCount.value = this.cardFundsActiveCount.value + Uint64(1);

    // Add the card fund to the partnerCardFundOwner index map
    this.partnerCardFundOwner(partnerKey).value = cardFundAddr;

    emit<CardFundCreatedEvent>('CardFundCreated', {
      cardFundOwner: Txn.sender,
      cardFund: cardFundAddr,
      partnerChannel: cardFundSetup.partnerChannel,
      reference: cardFundSetup.reference,
    });

    // Delete the card fund setup data
    this.cardFundsSetup(setupKey).delete();

    return cardFundAddr;
  }

  /**
   * Close card fund account. This permanently removes the rekey and deletes the account from the ledger.
   */
  public cardFundClose(cardFund: Account): void {
    // only card fund owner can close it
    assert(this.isCardFundOwner(cardFund), 'SENDER_NOT_ALLOWED');
    const cardFundData = clone(this.cardFunds(cardFund).value);
    const partnerKey: PartnerCardFundData = {
      partnerChannel: cardFundData.partnerChannel,
      cardFundOwner: cardFundData.owner,
    };

    itxn
      .payment({
        sender: cardFund,
        receiver: cardFund,
        amount: Uint64(0),
        closeRemainderTo: Txn.sender,
        fee: Uint64(0),
      })
      .submit();

    const boxCost = this.getCardFundBoxMbr(cardFundData.reference);

    itxn
      .payment({
        receiver: Txn.sender,
        amount: boxCost,
        fee: Uint64(0),
      })
      .submit();

    // Delete the card fund from the box
    this.cardFunds(cardFund).delete();

    // Decrement active card funds
    this.cardFundsActiveCount.value = this.cardFundsActiveCount.value - Uint64(1);

    // Remove the partner-card-fund-owner index entry
    this.partnerCardFundOwner(partnerKey).delete();

    emit<CardFundClosedEvent>('CardFundClosed', {
      cardFundOwner: cardFundData.owner,
      cardFund,
      partnerChannel: cardFundData.partnerChannel,
      reference: cardFundData.reference,
    });
  }

  /**
   * Retrieves the minimum balance requirement for adding an asset to the allowlist.
   */
  public getAssetAllowlistMbr(): uint64 {
    // Box Cost: 2500 + 400 * (Prefix + AssetID + Address)
    const assetSettlementAddressCost: uint64 = Uint64(2500) + Uint64(400) * Uint64(2 + 8 + 32);
    return Global.assetOptInMinBalance + assetSettlementAddressCost;
  }

  /**
   * Allows the master contract to flag intent of accepting an asset.
   */
  public assetAllowlistAdd(mbr: gtxn.PaymentTxn, asset: Asset, settlementAddress: Account): void {
    this.onlyOwner();
    assert(!Global.currentApplicationAddress.isOptedIn(asset), 'ASSET_ALREADY_OPTED_IN');

    assertMatch(mbr, {
      receiver: Global.currentApplicationAddress,
      amount: this.getAssetAllowlistMbr(),
    });

    itxn
      .assetTransfer({
        sender: Global.currentApplicationAddress,
        assetReceiver: Global.currentApplicationAddress,
        xferAsset: asset,
        assetAmount: Uint64(0),
        fee: Uint64(0),
      })
      .submit();

    emit<AssetAllowlistAddedEvent>('AssetAllowlistAdded', { asset });

    this.updateSettlementAddress(asset, settlementAddress);
  }

  /**
   * Allows the master contract to reject accepting an asset.
   */
  public assetAllowlistRemove(asset: Asset): void {
    this.onlyOwner();

    assert(Global.currentApplicationAddress.isOptedIn(asset), 'ASSET_NOT_OPTED_IN');

    // Asset balance must be zero to close out of it.
    itxn
      .assetTransfer({
        sender: Global.currentApplicationAddress,
        assetReceiver: Global.currentApplicationAddress,
        assetCloseTo: Global.currentApplicationAddress,
        xferAsset: asset,
        assetAmount: Uint64(0),
        fee: Uint64(0),
      })
      .submit();

    // Delete the settlement address, freeing up MBR
    this.settlementAddress(asset).delete();

    itxn
      .payment({
        receiver: Txn.sender,
        amount: this.getAssetAllowlistMbr(),
        fee: Uint64(0),
      })
      .submit();

    emit<AssetAllowlistRemovedEvent>('AssetAllowlistRemoved', { asset });
  }

  /**
   * Debits the specified amount of the given asset from the card account.
   */
  public cardFundDebit(cardFund: Account, asset: Asset, amount: uint64, nonce: uint64, ref: string): void {
    this.whenNotPaused();
    this.onlySettler();

    // Ensure the nonce is correct
    const expectedPaymentNonce: uint64 = this.cardFunds(cardFund).value.paymentNonce + Uint64(1);
    assert(expectedPaymentNonce === nonce, 'NONCE_INVALID');

    itxn
      .assetTransfer({
        sender: cardFund,
        assetReceiver: Global.currentApplicationAddress,
        xferAsset: asset,
        assetAmount: amount,
        note: ref,
        fee: Uint64(0),
      })
      .submit();

    emit<DebitEvent>('Debit', {
      card: cardFund,
      asset,
      amount,
      nonce,
      reference: ref,
    });

    // Increment the nonce
    const cardFundData = clone(this.cardFunds(cardFund).value);
    cardFundData.paymentNonce = expectedPaymentNonce;
    this.cardFunds(cardFund).value = clone(cardFundData);
  }

  /**
   * Retrieves the settler role address.
   */
  @abimethod({ readonly: true })
  public getSettlerRole(): Account {
    return this.settlerRoleAddress.value;
  }

  /**
   * Sets the settler role address.
   */
  public setSettlerRole(newSettlerAddress: Account): void {
    this.onlyOwner();

    this.settlerRoleAddress.value = newSettlerAddress;
  }

  /**
   * Refunds a specified amount of an asset to a card account.
   */
  public cardFundRefund(cardFund: Account, asset: Asset, amount: uint64, nonce: uint64, ref: string): void {
    this.whenNotPaused();
    this.onlySettler();

    const expectedPaymentNonce: uint64 = this.cardFunds(cardFund).value.paymentNonce + Uint64(1);
    assert(expectedPaymentNonce === nonce, 'NONCE_INVALID');

    itxn
      .assetTransfer({
        sender: Global.currentApplicationAddress,
        assetReceiver: cardFund,
        xferAsset: asset,
        assetAmount: amount,
        note: ref,
        fee: Uint64(0),
      })
      .submit();

    emit<RefundEvent>('Refund', {
      card: cardFund,
      asset,
      amount,
      nonce,
      reference: ref,
    });

    const cardFundData = clone(this.cardFunds(cardFund).value);
    cardFundData.paymentNonce = expectedPaymentNonce;
    this.cardFunds(cardFund).value = clone(cardFundData);
  }

  /**
   * Retrieves the current available nonce for settlements.
   */
  @abimethod({ readonly: true })
  public getSettlementNonce(): uint64 {
    return this.settlementNonce.value;
  }

  /**
   * Retrieves the current available nonce for the card fund.
   */
  @abimethod({ readonly: true })
  public getCardFundPaymentNonce(cardFund: Account): uint64 {
    return this.cardFunds(cardFund).value.paymentNonce;
  }

  /**
   * Retrieves the next available nonce for the card fund.
   */
  @abimethod({ readonly: true })
  public getCardFundWithdrawalNonce(cardFund: Account): uint64 {
    return this.cardFunds(cardFund).value.withdrawalNonce;
  }

  /**
   * Retrieves the card fund data for a given card fund address.
   */
  @abimethod({ readonly: true })
  public getCardFundData(cardFund: Account): CardFundData {
    return clone(this.cardFunds(cardFund).value);
  }

  /**
   * Retrieves the settlement address for the specified asset.
   */
  @abimethod({ readonly: true })
  public getSettlementAddress(asset: Asset): Account {
    assert(this.settlementAddress(asset).exists, 'SETTLEMENT_ADDRESS_NOT_FOUND');
    return this.settlementAddress(asset).value;
  }

  /**
   * Sets the settlement address for a given settlement asset.
   */
  public setSettlementAddress(settlementAsset: Asset, newSettlementAddress: Account): void {
    this.onlyOwner();
    this.updateSettlementAddress(settlementAsset, newSettlementAddress);
  }

  /**
   * Settles a payment by transferring an asset to the specified recipient.
   */
  public settle(asset: Asset, amount: uint64, nonce: uint64): void {
    this.whenNotPaused();
    this.onlySettler();

    const expectedSettlementNonce: uint64 = this.settlementNonce.value + Uint64(1);
    assert(expectedSettlementNonce === nonce, 'NONCE_INVALID');
    const assetReceiver = this.getSettlementAddress(asset);

    itxn
      .assetTransfer({
        sender: Global.currentApplicationAddress,
        assetReceiver,
        xferAsset: asset,
        assetAmount: amount,
        fee: Uint64(0),
      })
      .submit();

    emit<SettlementEvent>('Settlement', {
      recipient: assetReceiver,
      asset,
      amount,
      nonce,
    });

    // Increment the settlement nonce
    this.settlementNonce.value = expectedSettlementNonce;
  }

  /**
   * Retrieves the minimum balance requirement for adding an asset to the card fund.
   */
  public getCardFundAssetMbr(): uint64 {
    return Global.assetOptInMinBalance;
  }

  // ===== Card Holder Methods =====
  /**
   * Allows the depositor (or owner) to OptIn to an asset, increasing the minimum balance requirement of the account.
   */
  public cardFundEnableAsset(mbr: gtxn.PaymentTxn, cardFund: Account, asset: Asset): void {
    assert(this.isOwner() || this.isCardFundOwner(cardFund), 'SENDER_NOT_ALLOWED');

    assertMatch(mbr, {
      receiver: Global.currentApplicationAddress,
      amount: this.getCardFundAssetMbr(),
    });

    itxn
      .payment({
        receiver: cardFund,
        amount: this.getCardFundAssetMbr(),
        fee: Uint64(0),
      })
      .submit();

    this.cardFundAssetOptIn(cardFund, asset);
  }

  /**
   * Allows the depositor (or owner) to CloseOut of an asset.
   */
  public cardFundDisableAsset(cardFund: Account, asset: Asset): void {
    assert(this.isOwner() || this.isCardFundOwner(cardFund), 'SENDER_NOT_ALLOWED');

    this.cardFundAssetCloseOut(cardFund, asset);
  }

  /**
   * Allows the Card Holder to initiate a permissionless withdrawal request.
   */
  @abimethod({ allowActions: ['NoOp', 'OptIn'] })
  public cardFundInitPermissionlessWithdrawal(
    cardFund: Account,
    asset: Asset,
    amount: uint64,
  ): PermissionlessWithdrawalRequest {
    assert(this.isCardFundOwner(cardFund), 'SENDER_NOT_ALLOWED');
    const cardFundData = clone(this.cardFunds(cardFund).value);
    assert(amount <= asset.balance(cardFund), 'INSUFFICIENT_BALANCE');

    const withdrawal: PermissionlessWithdrawalRequest = {
      cardFund,
      asset,
      amount,
      createdAt: Global.latestTimestamp,
      nonce: cardFundData.withdrawalNonce + Uint64(1),
    };
    const withdrawalKey: WithdrawalKey = { owner: Txn.sender, cardFund };
    this.withdrawals(withdrawalKey).value = clone(withdrawal);

    emit<WithdrawalRequestEvent>('WithdrawalRequest', {
      cardFund,
      recipient: Txn.sender,
      asset,
      amount,
      createdAt: Global.latestTimestamp,
      nonce: cardFundData.withdrawalNonce + Uint64(1),
    });

    return clone(withdrawal);
  }

  /**
   * Allows the Card Holder to cancel a withdrawal request.
   */
  public cardFundWithdrawalCancel(cardFund: Account): void {
    assert(this.isCardFundOwner(cardFund), 'SENDER_NOT_ALLOWED');
    const withdrawalKey: WithdrawalKey = { owner: Txn.sender, cardFund };
    assert(this.withdrawals(withdrawalKey).exists, 'WITHDRAWAL_REQUEST_NOT_FOUND');
    const withdrawalRequest = clone(this.withdrawals(withdrawalKey).value);
    emit<WithdrawalRequestCancelledEvent>('WithdrawalRequestCancelled', {
      cardFund: withdrawalRequest.cardFund,
      recipient: Txn.sender,
      asset: withdrawalRequest.asset,
      amount: withdrawalRequest.amount,
      createdAt: withdrawalRequest.createdAt,
      nonce: withdrawalRequest.nonce,
    });
    this.withdrawals(withdrawalKey).delete();
  }

  /**
   * Executes a permissionless withdrawal once the wait time has lapsed.
   */
  @abimethod({ allowActions: ['NoOp', 'CloseOut'] })
  public cardFundExecutePermissionlessWithdrawal(cardFund: Account, amount: uint64): void {
    assert(this.isCardFundOwner(cardFund), 'SENDER_NOT_ALLOWED');
    const withdrawalKey: WithdrawalKey = { owner: Txn.sender, cardFund };
    assert(this.withdrawals(withdrawalKey).exists, 'WITHDRAWAL_REQUEST_NOT_FOUND');
    const cardFundData = clone(this.cardFunds(cardFund).value);
    const withdrawal = clone(this.withdrawals(withdrawalKey).value);
    assert(amount <= withdrawal.amount, 'AMOUNT_INVALID');
    assert(cardFundData.withdrawalNonce + Uint64(1) === withdrawal.nonce, 'NONCE_INVALID');

    const releaseTime: uint64 = withdrawal.createdAt + this.withdrawalWaitTime.value;
    assert(Global.latestTimestamp >= releaseTime, 'WITHDRAWAL_TIME_INVALID');

    // Issue the withdrawal
    this.withdrawFunds(
      cardFund,
      withdrawal.asset,
      amount,
      withdrawal.createdAt,
      withdrawal.nonce,
      WithdrawalTypePermissionLess,
    );
    this.withdrawals(withdrawalKey).delete();
  }

  /**
   * Withdraws funds before the withdrawal timestamp has lapsed, by using the early withdrawal signature provided by Immersve.
   */
  public cardFundExecuteApprovedWithdrawal(
    cardFund: Account,
    asset: Asset,
    amount: uint64,
    expiresAt: uint64,
    nonce: uint64,
    signature: bytes,
  ): void {
    assert(this.isCardFundOwner(cardFund), 'SENDER_NOT_ALLOWED');
    const cardFundData = clone(this.cardFunds(cardFund).value);

    assert(Global.latestTimestamp < expiresAt, 'WITHDRAWAL_TIME_INVALID');
    const expectedWithdrawalNonce: uint64 = cardFundData.withdrawalNonce + Uint64(1);
    assert(expectedWithdrawalNonce === nonce, 'NONCE_INVALID');

    const withdrawal: ApprovedWithdrawalRequest = {
      cardFund,
      recipient: Txn.sender,
      asset,
      amount,
      expiresAt,
      nonce,
      genesisHash: Global.genesisHash,
    };

    const withdrawalHash = op.sha256(arc4.encodeArc4(withdrawal));

    // Need at least 2500 Opcode budget for the signature verification
    ensureBudget(2500);

    assert(
      op.ed25519verifyBare(withdrawalHash, signature, this.settlerRoleAddress.value.bytes),
      'SIGNATURE_INVALID',
    );

    // Issue the withdrawal
    this.withdrawFunds(cardFund, asset, amount, expiresAt, nonce, WithdrawalTypeApproved);
  }
}
