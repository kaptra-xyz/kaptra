// SPDX-License-Identifier: Apache-2.0
// Test stand-in with the same ABI as Circle's PQRegistry (the real one needs
// Cancun's MCOPY, which the local chain lacks). Used by e2e/arc/pq-registry.mjs only.
pragma solidity ^0.8.20;

contract MockPQRegistry {
    struct Registration { uint64 blockNumber; uint64 timestamp; bool isRevocation; bool fromEOA; bytes32 scheme; bytes payload; }
    mapping(address => Registration[]) private h;
    event Registered(address indexed account, uint256 index, bytes32 indexed scheme, bool fromEOA, bytes32 indexed payloadHash, bytes payload);

    function register(bytes32 scheme, bytes calldata payload) external {
        require(payload.length > 0 && payload.length <= 8192, "payload");
        bool eoa = tx.origin == msg.sender && msg.sender.code.length == 0;
        h[msg.sender].push(Registration(uint64(block.number), uint64(block.timestamp), false, eoa, scheme, payload));
        emit Registered(msg.sender, h[msg.sender].length - 1, scheme, eoa, keccak256(payload), payload);
    }
    function revoke() external {
        h[msg.sender].push(Registration(uint64(block.number), uint64(block.timestamp), true, false, bytes32(0), ""));
    }
    function registrationCount(address a) external view returns (uint256) { return h[a].length; }
    function getRegistration(address a, uint256 i) external view returns (Registration memory) { return h[a][i]; }
}
