// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {ProviderFailover} from "../../escrow/provider_failover/ProviderFailover.sol";

interface VmProviderFailover {
    function addr(uint256 privateKey) external returns (address);
    function sign(uint256 privateKey, bytes32 digest) external returns (uint8 v, bytes32 r, bytes32 s);
    function prank(address sender) external;
    function warp(uint256 timestamp) external;
}

contract ProviderFailoverTest {
    VmProviderFailover private constant vm =
        VmProviderFailover(address(uint160(uint256(keccak256("hevm cheat code")))));
    uint256 private constant SIGNER_KEY = 0xA11CE;
    uint256 private constant EXECUTOR_KEY = 0xB0B;
    bytes32 private constant DOMAIN_TYPEHASH =
        keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)");
    bytes32 private constant INTENT_TYPEHASH = keccak256(
        "FailoverIntent(bytes32 paymentId,bytes32 fromProvider,bytes32 toProvider,uint256 nonce,uint256 deadline,address executor)"
    );

    function testValidIntentAdvancesNonceAndRejectsReplay() external {
        address signer = vm.addr(SIGNER_KEY);
        address executor = vm.addr(EXECUTOR_KEY);
        ProviderFailover failover = new ProviderFailover(signer);
        uint256 deadline = block.timestamp + 120;
        bytes32 paymentId = keccak256("payment");
        bytes32 fromProvider = keccak256("primary");
        bytes32 toProvider = keccak256("backup");
        bytes memory signature = _sign(failover, paymentId, fromProvider, toProvider, 0, deadline, executor);

        vm.prank(executor);
        failover.executeFailover(paymentId, fromProvider, toProvider, 0, deadline, executor, signature);
        require(failover.nextNonce() == 1, "nonce not advanced");

        vm.prank(executor);
        (bool replaySucceeded,) = address(failover).call(
            abi.encodeCall(
                failover.executeFailover,
                (paymentId, fromProvider, toProvider, 0, deadline, executor, signature)
            )
        );
        require(!replaySucceeded, "replay accepted");
    }

    function testExpiredIntentReverts() external {
        ProviderFailover failover = new ProviderFailover(vm.addr(SIGNER_KEY));
        uint256 deadline = block.timestamp + 1;
        address executor = vm.addr(EXECUTOR_KEY);
        bytes32 paymentId = keccak256("payment");
        bytes32 fromProvider = keccak256("primary");
        bytes32 toProvider = keccak256("backup");
        bytes memory signature = _sign(failover, paymentId, fromProvider, toProvider, 0, deadline, executor);

        vm.warp(deadline);
        vm.prank(executor);
        (bool succeeded,) = address(failover).call(
            abi.encodeCall(
                failover.executeFailover,
                (paymentId, fromProvider, toProvider, 0, deadline, executor, signature)
            )
        );
        require(!succeeded, "expired intent accepted");
    }

    function _sign(
        ProviderFailover failover,
        bytes32 paymentId,
        bytes32 fromProvider,
        bytes32 toProvider,
        uint256 nonce,
        uint256 deadline,
        address executor
    ) private returns (bytes memory) {
        bytes32 structHash = keccak256(
            abi.encode(INTENT_TYPEHASH, paymentId, fromProvider, toProvider, nonce, deadline, executor)
        );
        bytes32 domainSeparator = keccak256(
            abi.encode(
                DOMAIN_TYPEHASH,
                keccak256("AgenticPayProviderFailover"),
                keccak256("1"),
                block.chainid,
                address(failover)
            )
        );
        bytes32 digest = keccak256(abi.encodePacked("\x19\x01", domainSeparator, structHash));
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(SIGNER_KEY, digest);
        return abi.encodePacked(r, s, v);
    }
}
