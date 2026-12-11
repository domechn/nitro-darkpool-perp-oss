// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {MockUSDT} from "../src/MockUSDT.sol";
import {EnclaveRegistry} from "../src/EnclaveRegistry.sol";
import {Vault} from "../src/Vault.sol";

interface Vm {
    function startBroadcast() external;
    function stopBroadcast() external;
    function envAddress(string calldata) external returns (address);
}

/// forge script script/Deploy.s.sol --rpc-url $RPC --private-key $KEY --broadcast   (env OWNER = deployer address)
contract Deploy {
    Vm constant vm = Vm(address(uint160(uint256(keccak256("hevm cheat code")))));

    function run() external {
        address owner = vm.envAddress("OWNER");
        vm.startBroadcast();
        MockUSDT usdt = new MockUSDT();
        EnclaveRegistry reg = new EnclaveRegistry(owner);
        new Vault(address(usdt), address(reg), owner);
        vm.stopBroadcast();
    }
}
