using System;
using System.Collections.Generic;
using System.Linq;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Threading;
using System.Threading.Tasks;
using AgentGovernance.Approvals;
using ToolkitRequest = AgentGovernance.Approvals.ApprovalRequest;

namespace Deliverd.AgentGovernance;

/// <summary>How the toolkit's approval requests are put to people. Every field is optional.</summary>
public sealed class DeliverdApprovalOptions
{
    /// <summary>People, teams or groups who may decide. Your owners and admins when empty.</summary>
    public IList<string> Approvers { get; set; } = new List<string>();

    /// <summary>
    /// Stop waiting after this long. A request nobody decided by then stays open
    /// in Deliverd, and the transport throws so the toolkit fails closed; ask
    /// again with the same request and the same Deliverd request is found.
    /// Fifteen minutes when null.
    /// </summary>
    public TimeSpan? Timeout { get; set; }

    /// <summary>The flow (a project, in the app) the requests belong to.</summary>
    public string? FlowId { get; set; }

    /// <summary><c>low</c>, <c>medium</c>, <c>high</c> or <c>critical</c>. <c>high</c> when null.</summary>
    public string? Risk { get; set; }

    /// <summary>Anything you want back on every request's record. <c>source</c> and <c>toolkit</c> are added.</summary>
    public JsonObject? Metadata { get; set; }

    /// <summary>Polling, for the waits. Rarely worth changing.</summary>
    public IReadOnlyList<TimeSpan>? PollIntervals { get; set; }
}

/// <summary>
/// The Agent Governance Toolkit's <see cref="IApprovalTransport"/>, answered by a
/// person through Deliverd.
/// </summary>
/// <remarks>
/// Each action-bound <see cref="ToolkitRequest"/> becomes one Deliverd request,
/// filed under <c>agt:</c> and the toolkit's request id so a retry finds it, with
/// the action digest, policy version, approval chain and expiry on the record and
/// on the page the person reads. The answer comes back as the toolkit's
/// <see cref="ApprovalVote"/>: a human vote, with the person's name and the
/// Deliverd request as its assurance. A decline is a deny. So is an approval with
/// corrections, because the toolkit runs what it asked about, not what was
/// corrected.
/// </remarks>
public sealed class DeliverdApprovalTransport : IApprovalTransport
{
    /// <summary>The <c>source</c> on every request this files.</summary>
    public const string Source = "agent-governance-toolkit";

    /// <summary>The <see cref="ApprovalVote.IdentityAssurance"/> prefix: the Deliverd request id follows it.</summary>
    public const string Assurance = "deliverd-approval";

    private static readonly TimeSpan DefaultTimeout = TimeSpan.FromMinutes(15);

    private readonly DeliverdClient _deliverd;
    private readonly DeliverdApprovalOptions _options;

    /// <summary>Creates the transport over a Deliverd client.</summary>
    public DeliverdApprovalTransport(DeliverdClient deliverd, DeliverdApprovalOptions? options = null)
    {
        _deliverd = deliverd ?? throw new ArgumentNullException(nameof(deliverd));
        _options = options ?? new DeliverdApprovalOptions();
    }

    /// <summary>The external id a toolkit request is filed under.</summary>
    public static string ExternalIdFor(ToolkitRequest request) => "agt:" + request.ApprovalRequestId;

    /// <inheritdoc />
    public async Task<ApprovalVote> RequestApprovalAsync(ToolkitRequest request, CancellationToken cancellationToken = default)
    {
        if (request is null) throw new ArgumentNullException(nameof(request));
        var wait = new WaitOptions { Timeout = _options.Timeout ?? DefaultTimeout, PollIntervals = _options.PollIntervals };
        Decision decision;
        try
        {
            decision = await _deliverd.ApproveAsync(ApprovalFor(request, _options), wait, cancellationToken).ConfigureAwait(false);
        }
        catch (DeliverdTimeoutException e)
        {
            throw new ApprovalProtocolException(
                $"Nobody decided whether to run {request.Operation} in time. The request is still open in Deliverd; asking again for the same request finds it.",
                e);
        }
        return VoteFor(decision);
    }

    /// <summary>The Deliverd request one toolkit request becomes.</summary>
    internal static Deliverd.ApprovalRequest ApprovalFor(ToolkitRequest request, DeliverdApprovalOptions options)
    {
        var binding = new JsonObject
        {
            ["approvalRequestId"] = request.ApprovalRequestId,
            ["policyDecisionId"] = request.PolicyDecisionId,
            ["actionDigest"] = request.ActionDigest,
            ["agentId"] = request.AgentId,
            ["operation"] = request.Operation,
            ["policyVersion"] = request.PolicyVersion,
            ["chainId"] = request.ApprovalChainId,
            ["chainVersion"] = request.ApprovalChainVersion,
            ["expiresAt"] = request.ExpiresAt.ToUniversalTime().ToString("O"),
        };
        var metadata = options.Metadata?.DeepClone() as JsonObject ?? new JsonObject();
        metadata["source"] = Source;
        metadata["tool"] = request.Operation;
        metadata["toolkit"] = binding;

        var input = new JsonObject();
        foreach (var pair in request.PresentedCanonical())
        {
            input[pair.Key] = pair.Value is null ? null : JsonSerializer.SerializeToNode(pair.Value);
        }
        if (request.TargetResource is { Length: > 0 } target && !input.ContainsKey("target_resource")) input["target_resource"] = target;
        if (request.SubjectId is { Length: > 0 } subject && !input.ContainsKey("subject_id")) input["subject_id"] = subject;

        var lines = new List<string>
        {
            "The organisation's toolkit policy asks for a person.",
            $"Action digest: {request.ActionDigest}",
            $"Policy version: {request.PolicyVersion}",
            $"Approval chain: {request.ApprovalChainId} (version {request.ApprovalChainVersion})",
        };

        var approval = new Deliverd.ApprovalRequest
        {
            Title = $"Allow the agent to {request.Operation}",
            Description = string.Join("\n\n", lines),
            Risk = options.Risk ?? "high",
            ExternalId = ExternalIdFor(request),
            FlowId = options.FlowId,
            Metadata = metadata,
            Input = input,
            ExpiresAt = request.ExpiresAt,
        };
        foreach (var a in options.Approvers) approval.Approvers.Add(a);
        return approval;
    }

    /// <summary>The toolkit's vote for one Deliverd decision.</summary>
    internal static ApprovalVote VoteFor(Decision decision)
    {
        var allowed = decision.Approved && decision.Changes.Count == 0;
        var reason = decision.Approved
            ? (decision.Changes.Count == 0 ? "approved" : "approved_with_changes")
            : decision.Status;
        return new ApprovalVote
        {
            ApproverKind = ApproverKind.Human,
            ApproverIdentity = decision.DecidedBy is { Length: > 0 } who ? who : "deliverd:" + decision.Id,
            IdentityAssurance = $"{Assurance}:{decision.Id}",
            Decision = allowed ? ApprovalEntryDecision.Allow : ApprovalEntryDecision.Deny,
            ReasonCode = reason,
            ChainEntryId = "deliverd:" + decision.Id,
        };
    }
}
