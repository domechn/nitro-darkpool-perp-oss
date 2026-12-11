// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

interface IERC20 {
    function transfer(address to, uint256 v) external returns (bool);
    function transferFrom(address from, address to, uint256 v) external returns (bool);
}

interface IRegistry {
    function isEnclave(address) external view returns (bool);
}

/// @notice Custody + batch settlement for the dark-pool perp. Balances live only inside the enclave;
/// the chain stores a Merkle root of accounts and pays withdrawals the enclave signed.
contract Vault {
    struct Withdrawal {
        address user;
        uint256 amount;
    }

    IERC20 public immutable usdt;
    IRegistry public immutable registry;
    address public owner;

    bytes32 public stateRoot; // current account Merkle root (0 = genesis)
    uint256 public nextBatchId; // next batch id to settle
    uint256 public depositCount; // number of deposits ever made (also next depositIndex)
    uint256 public depositsProcessed; // deposits the enclave has acknowledged

    event Deposit(address indexed user, uint256 amount, uint256 depositIndex);
    event BatchSettled(
        uint256 indexed batchId, bytes32 prevRoot, bytes32 newRoot, bytes32 blobHash, uint256 depositsProcessed, uint256 withdrawals
    );
    event Withdrawn(address indexed user, uint256 amount, uint256 indexed batchId);
    event EpochReset(uint256 nextBatchId);

    modifier onlyOwner() {
        require(msg.sender == owner, "owner");
        _;
    }

    constructor(address _usdt, address _registry, address _owner) {
        usdt = IERC20(_usdt);
        registry = IRegistry(_registry);
        owner = _owner;
    }

    function deposit(uint256 amount) external {
        require(amount > 0, "amount");
        require(usdt.transferFrom(msg.sender, address(this), amount), "transferFrom");
        emit Deposit(msg.sender, amount, depositCount);
        depositCount += 1;
    }

    function digest(
        uint256 batchId,
        bytes32 prevRoot,
        bytes32 newRoot,
        bytes32 blobHash,
        uint256 _depositsProcessed,
        Withdrawal[] calldata withdrawals
    ) public view returns (bytes32) {
        return keccak256(abi.encode(block.chainid, address(this), batchId, prevRoot, newRoot, blobHash, _depositsProcessed, withdrawals));
    }

    /// @notice Anyone (the relayer, who only pays gas) may submit an enclave-signed batch. `blob` is the batch's encrypted
    /// account data; it is only hashed here (kept in calldata, never in storage) so the signed blobHash binds it to the settlement.
    function settleBatch(
        uint256 batchId,
        bytes32 prevRoot,
        bytes32 newRoot,
        uint256 _depositsProcessed,
        Withdrawal[] calldata withdrawals,
        bytes calldata blob,
        bytes calldata sig
    ) external {
        bytes32 blobHash = keccak256(blob);
        require(batchId == nextBatchId, "batchId");
        require(prevRoot == stateRoot, "prevRoot");
        require(_depositsProcessed >= depositsProcessed && _depositsProcessed <= depositCount, "deposits");
        address signer = _recover(digest(batchId, prevRoot, newRoot, blobHash, _depositsProcessed, withdrawals), sig);
        require(signer != address(0) && registry.isEnclave(signer), "signer not registered");

        stateRoot = newRoot;
        nextBatchId = batchId + 1;
        depositsProcessed = _depositsProcessed;
        emit BatchSettled(batchId, prevRoot, newRoot, blobHash, _depositsProcessed, withdrawals.length);

        for (uint256 i = 0; i < withdrawals.length; i++) {
            require(usdt.transfer(withdrawals[i].user, withdrawals[i].amount), "pay");
            emit Withdrawn(withdrawals[i].user, withdrawals[i].amount, batchId);
        }
    }

    /// @notice TESTNET ONLY. After an enclave restart the in-memory state is gone and the new enclave has a new key,
    /// so the chain root no longer chains. The owner resets root and deposit cursor; the host then replays every
    /// Deposit event to the new enclave. Trading PnL and withdrawals already paid are NOT reconciled (known gap),
    /// so this is a custody-trusting escape hatch that must be removed or replaced by a forced-exit path on mainnet.
    function resetEpoch() external onlyOwner {
        stateRoot = bytes32(0);
        depositsProcessed = 0;
        emit EpochReset(nextBatchId);
    }

    function _recover(bytes32 h, bytes calldata sig) internal pure returns (address) {
        if (sig.length != 65) return address(0);
        bytes32 r = bytes32(sig[0:32]);
        bytes32 s = bytes32(sig[32:64]);
        uint8 v = uint8(sig[64]);
        if (v < 27) v += 27;
        if (uint256(s) > 0x7FFFFFFFFFFFFFFFFFFFFFFFFFFFFFFF5D576E7357A4501DDFE92F46681B20A0) return address(0);
        if (v != 27 && v != 28) return address(0);
        return ecrecover(h, v, r, s);
    }
}
