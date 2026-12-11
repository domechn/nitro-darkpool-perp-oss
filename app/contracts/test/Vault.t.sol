// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {MockUSDT} from "../src/MockUSDT.sol";
import {EnclaveRegistry} from "../src/EnclaveRegistry.sol";
import {Vault} from "../src/Vault.sol";

interface Vm {
    function sign(uint256 pk, bytes32 digest) external returns (uint8 v, bytes32 r, bytes32 s);
    function addr(uint256 pk) external returns (address);
    function prank(address) external;
    function expectRevert(bytes calldata) external;
    function chainId(uint256) external;
}

contract VaultTest {
    Vm constant vm = Vm(address(uint160(uint256(keccak256("hevm cheat code")))));
    uint256 constant ENCLAVE_PK = 0xA11CE;
    MockUSDT usdt;
    EnclaveRegistry reg;
    Vault vault;
    address enclave;
    address alice = address(0xA1);
    address bob = address(0xB0B);
    bytes pcr0;
    bytes constant BLOB = hex"0100000000000000000000000000dead";

    function setUp() public {
        enclave = vm.addr(ENCLAVE_PK);
        usdt = new MockUSDT();
        reg = new EnclaveRegistry(address(this));
        vault = new Vault(address(usdt), address(reg), address(this));
        pcr0 = new bytes(48);
        pcr0[0] = 0x11;
        reg.registerEnclave(enclave, pcr0);
        usdt.mint(alice, 1_000e6);
        vm.prank(alice);
        usdt.approve(address(vault), type(uint256).max);
        vm.prank(alice);
        vault.deposit(500e6);
        vm.prank(alice);
        vault.deposit(100e6);
    }

    function _sign(uint256 pk, uint256 id, bytes32 prev, bytes32 nr, bytes memory blob, uint256 dp, Vault.Withdrawal[] memory w)
        internal
        returns (bytes memory)
    {
        bytes32 d = keccak256(abi.encode(block.chainid, address(vault), id, prev, nr, keccak256(blob), dp, w));
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(pk, d);
        return abi.encodePacked(r, s, v);
    }

    function _w(address u, uint256 a) internal pure returns (Vault.Withdrawal[] memory w) {
        w = new Vault.Withdrawal[](1);
        w[0] = Vault.Withdrawal(u, a);
    }

    function _fails(bytes memory sig, uint256 id, bytes32 prev, uint256 dp, string memory why) internal {
        Vault.Withdrawal[] memory w = new Vault.Withdrawal[](0);
        try vault.settleBatch(id, prev, bytes32(uint256(2)), dp, w, BLOB, sig) {
            revert(string.concat("should have reverted: ", why));
        } catch {}
    }

    function testHappyPathChainsAndPays() public {
        Vault.Withdrawal[] memory w = _w(bob, 50e6);
        bytes memory sig = _sign(ENCLAVE_PK, 0, bytes32(0), bytes32(uint256(1)), BLOB, 2, w);
        vault.settleBatch(0, bytes32(0), bytes32(uint256(1)), 2, w, BLOB, sig);
        require(vault.stateRoot() == bytes32(uint256(1)), "root");
        require(vault.nextBatchId() == 1, "id");
        require(vault.depositsProcessed() == 2, "dp");
        require(usdt.balanceOf(bob) == 50e6, "paid");
        // next batch must chain from root 1
        Vault.Withdrawal[] memory none = new Vault.Withdrawal[](0);
        bytes memory sig2 = _sign(ENCLAVE_PK, 1, bytes32(uint256(1)), bytes32(uint256(2)), BLOB, 2, none);
        vault.settleBatch(1, bytes32(uint256(1)), bytes32(uint256(2)), 2, none, BLOB, sig2);
        require(vault.stateRoot() == bytes32(uint256(2)), "root2");
    }

    function testRejectsUnregisteredSigner() public {
        Vault.Withdrawal[] memory none = new Vault.Withdrawal[](0);
        bytes memory sig = _sign(0xBAD, 0, bytes32(0), bytes32(uint256(2)), BLOB, 0, none);
        _fails(sig, 0, bytes32(0), 0, "unregistered");
    }

    function testRejectsBadPrevRootBatchIdDeposits() public {
        Vault.Withdrawal[] memory none = new Vault.Withdrawal[](0);
        bytes memory s1 = _sign(ENCLAVE_PK, 0, bytes32(uint256(7)), bytes32(uint256(2)), BLOB, 0, none);
        _fails(s1, 0, bytes32(uint256(7)), 0, "prevRoot");
        bytes memory s2 = _sign(ENCLAVE_PK, 5, bytes32(0), bytes32(uint256(2)), BLOB, 0, none);
        _fails(s2, 5, bytes32(0), 0, "batchId");
        bytes memory s3 = _sign(ENCLAVE_PK, 0, bytes32(0), bytes32(uint256(2)), BLOB, 3, none);
        _fails(s3, 0, bytes32(0), 3, "deposits > count");
    }

    function testRejectsTamperedWithdrawalsAndReplay() public {
        Vault.Withdrawal[] memory w = _w(bob, 10e6);
        bytes memory sig = _sign(ENCLAVE_PK, 0, bytes32(0), bytes32(uint256(1)), BLOB, 0, w);
        Vault.Withdrawal[] memory evil = _w(bob, 11e6);
        try vault.settleBatch(0, bytes32(0), bytes32(uint256(1)), 0, evil, BLOB, sig) {
            revert("tamper accepted");
        } catch {}
        vault.settleBatch(0, bytes32(0), bytes32(uint256(1)), 0, w, BLOB, sig);
        try vault.settleBatch(0, bytes32(0), bytes32(uint256(1)), 0, w, BLOB, sig) {
            revert("replay accepted");
        } catch {}
    }

    function testRejectsTamperedBlob() public {
        Vault.Withdrawal[] memory none = new Vault.Withdrawal[](0);
        bytes memory sig = _sign(ENCLAVE_PK, 0, bytes32(0), bytes32(uint256(1)), BLOB, 2, none);
        bytes memory bad = abi.encodePacked(BLOB, hex"00");
        try vault.settleBatch(0, bytes32(0), bytes32(uint256(1)), 2, none, bad, sig) {
            revert("tampered blob accepted");
        } catch {}
        try vault.settleBatch(0, bytes32(0), bytes32(uint256(1)), 2, none, "", sig) {
            revert("empty blob accepted");
        } catch {}
        vault.settleBatch(0, bytes32(0), bytes32(uint256(1)), 2, none, BLOB, sig);
        require(vault.nextBatchId() == 1, "settled");
    }

    function testDepositEventIndexAndCount() public {
        require(vault.depositCount() == 2, "count");
    }

    function testRegistryRejectsZeroPcr0AndNonOwner() public {
        bytes memory z = new bytes(48);
        try reg.registerEnclave(address(0x1234), z) {
            revert("zero pcr0 accepted");
        } catch {}
        vm.prank(alice);
        try reg.registerEnclave(address(0x1234), pcr0) {
            revert("non-owner accepted");
        } catch {}
    }

    function testRegistryRejectsMockPcr0() public {
        bytes memory m = new bytes(48); // the --dev enclave reports 48 x 0x4d ("MMMM...")
        for (uint256 i = 0; i < 48; i++) m[i] = 0x4d;
        try reg.registerEnclave(address(0x1234), m) {
            revert("mock pcr0 accepted");
        } catch {}
        reg.registerEnclave(address(0x1234), pcr0); // a real-looking PCR0 still registers
    }

    function testResetEpochOwnerOnly() public {
        Vault.Withdrawal[] memory none = new Vault.Withdrawal[](0);
        bytes memory sig = _sign(ENCLAVE_PK, 0, bytes32(0), bytes32(uint256(1)), BLOB, 2, none);
        vault.settleBatch(0, bytes32(0), bytes32(uint256(1)), 2, none, BLOB, sig);
        vm.prank(alice);
        try vault.resetEpoch() {
            revert("non-owner reset");
        } catch {}
        vault.resetEpoch();
        require(vault.stateRoot() == bytes32(0) && vault.depositsProcessed() == 0 && vault.nextBatchId() == 1, "reset");
    }

    /// @dev fixed digest vector shared with enclave (CONTRACT.md). chainid 31337 (foundry default), vault at fixed address.
    function testDigestVectorMatchesDocs() public {
        Vault.Withdrawal[] memory w = _w(address(0x1111111111111111111111111111111111111111), 5e6);
        bytes32 d = keccak256(
            abi.encode(
                uint256(31337), address(0x2222222222222222222222222222222222222222), uint256(3), bytes32(uint256(0xaa)), bytes32(uint256(0xbb)),
                bytes32(uint256(0xcc)), uint256(4), w
            )
        );
        require(d == DIGEST_VECTOR, "digest vector");
    }

    bytes32 constant DIGEST_VECTOR = 0xa62283d695ef7b309f3c5695d68bebefe9f260ee057e952ada98c85450475156;
}
