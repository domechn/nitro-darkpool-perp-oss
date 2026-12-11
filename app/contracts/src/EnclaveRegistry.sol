// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @notice Allow-list of enclave signer addresses and the PCR0 they were attested with.
/// The owner registers a signer AFTER checking the Nitro attestation off-chain
/// (scripts/verify-attestation). The chain does not verify the attestation itself (demo trust shortcut).
contract EnclaveRegistry {
    address public owner;
    mapping(address => bytes) public pcr0Of; // signer => PCR0 (48 bytes, SHA-384)
    mapping(address => bool) public isEnclave;

    event EnclaveRegistered(address indexed signer, bytes pcr0);
    event EnclaveRevoked(address indexed signer);
    event OwnerChanged(address indexed owner);

    modifier onlyOwner() {
        require(msg.sender == owner, "owner");
        _;
    }

    constructor(address _owner) {
        owner = _owner;
    }

    function setOwner(address o) external onlyOwner {
        require(o != address(0), "zero");
        owner = o;
        emit OwnerChanged(o);
    }

    function registerEnclave(address signer, bytes calldata pcr0) external onlyOwner {
        require(signer != address(0), "zero signer");
        require(pcr0.length == 48, "pcr0 len");
        bool nonzero;
        for (uint256 i = 0; i < pcr0.length; i++) {
            if (pcr0[i] != 0) {
                nonzero = true;
                break;
            }
        }
        require(nonzero, "pcr0 all zero (debug-mode enclave)");
        // A real SHA-384 measurement never has 48 identical bytes; the --dev mock reports 0x4d repeated.
        bool varied;
        for (uint256 i = 1; i < pcr0.length; i++) {
            if (pcr0[i] != pcr0[0]) {
                varied = true;
                break;
            }
        }
        require(varied, "pcr0 is a mock pattern (dev enclave)");
        pcr0Of[signer] = pcr0;
        isEnclave[signer] = true;
        emit EnclaveRegistered(signer, pcr0);
    }

    function revokeEnclave(address signer) external onlyOwner {
        isEnclave[signer] = false;
        emit EnclaveRevoked(signer);
    }
}
