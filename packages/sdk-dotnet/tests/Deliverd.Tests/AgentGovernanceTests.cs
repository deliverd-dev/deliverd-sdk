using System;
using System.Linq;
using System.Text.Json.Nodes;
using System.Threading.Tasks;
using AgentGovernance.Approvals;
using Deliverd.AgentGovernance;
using Xunit;
using ToolkitRequest = AgentGovernance.Approvals.ApprovalRequest;

namespace Deliverd.Tests;

/// <summary>
/// The toolkit's own <see cref="ToolkitRequest"/> through the transport, over an
/// in-memory Deliverd. What matters: a decline is never an allow, a correction is
/// never an allow, and the same toolkit request asked twice is one request.
/// </summary>
public class AgentGovernanceTests
{
    private static ToolkitRequest Request(string id = "ar_123") => new()
    {
        ApprovalRequestId = id,
        PolicyDecisionId = "pd_1",
        ActionDigest = new string('a', 64),
        AgentId = "did:agentmesh:payments",
        Operation = "payments.transfer",
        TargetResource = "acct:42",
        PolicyVersion = "2026.12",
        ApprovalChainId = "chain_1",
        ApprovalChainVersion = "3",
        ExpiresAt = new DateTimeOffset(2026, 12, 21, 12, 0, 0, TimeSpan.Zero),
    };

    [Fact]
    public async Task An_approval_is_a_human_allow_bound_to_the_toolkit_request()
    {
        var fake = new FakeDeliverd();
        var transport = new DeliverdApprovalTransport(fake.Client(), new DeliverdApprovalOptions { Approvers = { "finance" } });

        var vote = await transport.RequestApprovalAsync(Request());

        Assert.Equal(ApprovalEntryDecision.Allow, vote.Decision);
        Assert.Equal(ApproverKind.Human, vote.ApproverKind);
        Assert.Equal("Dana", vote.ApproverIdentity);
        Assert.StartsWith("deliverd-approval:apr_", vote.IdentityAssurance);

        var sent = fake.Seen.First(s => s.Method == "POST").Body!;
        Assert.Equal("agt:ar_123", sent["externalId"]!.GetValue<string>());
        var toolkit = sent["metadata"]!["toolkit"]!.AsObject();
        Assert.Equal("agent-governance-toolkit", sent["metadata"]!["source"]!.GetValue<string>());
        Assert.Equal(new string('a', 64), toolkit["actionDigest"]!.GetValue<string>());
        Assert.Equal("2026.12", toolkit["policyVersion"]!.GetValue<string>());
        Assert.Equal("chain_1", toolkit["chainId"]!.GetValue<string>());
        Assert.Equal("acct:42", sent["input"]!["target_resource"]!.GetValue<string>());
    }

    [Fact]
    public async Task A_decline_is_a_deny()
    {
        var fake = new FakeDeliverd { Person = _ => (ApprovalStatus.Rejected, "Wrong payee", null) };
        var vote = await new DeliverdApprovalTransport(fake.Client()).RequestApprovalAsync(Request());
        Assert.Equal(ApprovalEntryDecision.Deny, vote.Decision);
        Assert.Equal(ApprovalStatus.Rejected, vote.ReasonCode);
    }

    [Fact]
    public async Task An_approval_with_corrections_is_a_deny()
    {
        var changes = new JsonArray(new JsonObject { ["field"] = "amount", ["from"] = 4200, ["to"] = 420 });
        var fake = new FakeDeliverd { Person = _ => (ApprovalStatus.Approved, null, changes) };
        var vote = await new DeliverdApprovalTransport(fake.Client()).RequestApprovalAsync(Request());
        Assert.Equal(ApprovalEntryDecision.Deny, vote.Decision);
        Assert.Equal("approved_with_changes", vote.ReasonCode);
    }

    [Fact]
    public async Task The_same_toolkit_request_asked_twice_is_one_request()
    {
        var fake = new FakeDeliverd();
        var transport = new DeliverdApprovalTransport(fake.Client());
        await transport.RequestApprovalAsync(Request());
        await transport.RequestApprovalAsync(Request());
        Assert.Single(fake.Approvals);
    }
}
