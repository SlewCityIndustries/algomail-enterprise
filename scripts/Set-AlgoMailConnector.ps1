# Copyright (c) 2026 SlewCityIndustries
# Licensed under the MIT License. See LICENSE file in the project root.
<#
.SYNOPSIS
  Prepares Exchange Online for AlgoMail Enterprise, and later locks it so that inbound mail must come through the gateway.
.DESCRIPTION
  Connect first:  Install-Module ExchangeOnlineManagement; Connect-ExchangeOnline
  -Stage Prepare  Before the MX change. Trusts the gateway's ARC seal, creates an inbound connector WITHOUT the
                  restriction, switches on Enhanced Filtering for it, and sends a blind copy of outgoing mail to the gateway.
  -Stage Lock     A day after the MX change. Turns on the restriction: Exchange Online then refuses internet mail that
                  does not come from the gateway.
  -Stage Unlock   Takes the restriction off again.
  Everything supports -WhatIf. Safe to run again.
.EXAMPLE
  ./Set-AlgoMailConnector.ps1 -Stage Prepare -GatewayIP 203.0.113.7 -GatewayHost gateway.contoso.com -LearnAddress 'learn+...@gateway.contoso.com' -WhatIf
.EXAMPLE
  ./Set-AlgoMailConnector.ps1 -Stage Lock -GatewayIP 203.0.113.7,203.0.113.8 -GatewayHost gateway.contoso.com
.EXAMPLE
  ./Set-AlgoMailConnector.ps1 -Stage Lock -GatewayIP 203.0.113.7 -GatewayHost gateway.contoso.com -CertificateName gateway.contoso.com
#>
[CmdletBinding(SupportsShouldProcess)]
param(
  [Parameter(Mandatory)][ValidateSet('Prepare', 'Lock', 'Unlock')][string]$Stage,
  [Parameter(Mandatory)][ValidatePattern('^[0-9./]+$')][string[]]$GatewayIP,
  [Parameter(Mandatory)][ValidatePattern('^[a-z0-9.-]+$')][string]$GatewayHost,
  # From the portal. Without it, no copies are set up.
  [string]$LearnAddress,
  # Restrict by the gateway's TLS certificate instead of its address. Needs secrets/relay_client.crt on the gateway.
  [string]$CertificateName,
  [string]$Name = 'AlgoMail gateway'
)
$ErrorActionPreference = 'Stop'
if (-not (Get-Command Get-InboundConnector -ErrorAction SilentlyContinue)) { throw 'Run Connect-ExchangeOnline first.' }

$connector = Get-InboundConnector | Where-Object Name -eq $Name

if ($Stage -eq 'Prepare') {
  # -ArcTrustedSealers replaces the whole list, so keep what is there.
  $sealers = @((Get-ArcConfig).ArcTrustedSealers -split '[,\s]+' | Where-Object { $_ })
  if ($sealers -notcontains $GatewayHost -and $PSCmdlet.ShouldProcess('ARC trusted sealers', "Add $GatewayHost")) {
    Set-ArcConfig -Identity Default -ArcTrustedSealers (($sealers + $GatewayHost) -join ',')
  }

  if (-not $connector -and $PSCmdlet.ShouldProcess($Name, "Create inbound partner connector for $($GatewayIP -join ', '), not restricting yet")) {
    New-InboundConnector -Name $Name -ConnectorType Partner -SenderDomains '*' -SenderIPAddresses $GatewayIP -RequireTls $true -RestrictDomainsToIPAddresses $false | Out-Null
  }
  # Enhanced Filtering: judge the sender before the gateway, not the gateway itself.
  if ($PSCmdlet.ShouldProcess($Name, 'Enable Enhanced Filtering (skip the last IP address)')) {
    Set-InboundConnector -Identity $Name -EFSkipLastIP $true
  }

  if ($LearnAddress) {
    $contact = Get-MailContact -ResultSize Unlimited | Where-Object { "$($_.ExternalEmailAddress)" -eq "SMTP:$LearnAddress" }
    if (-not $contact -and $PSCmdlet.ShouldProcess($LearnAddress, 'Create a hidden mail contact')) {
      New-MailContact -Name 'AlgoMail outgoing copies' -ExternalEmailAddress $LearnAddress | Out-Null
      Set-MailContact -Identity 'AlgoMail outgoing copies' -HiddenFromAddressListsEnabled $true
    }
    $rule = 'AlgoMail: copy of outgoing mail'
    if (-not (Get-TransportRule | Where-Object Name -eq $rule) -and $PSCmdlet.ShouldProcess($rule, 'Create transport rule')) {
      New-TransportRule -Name $rule -FromScope InOrganization -SentToScope NotInOrganization -BlindCopyTo $LearnAddress `
        -Comments 'Tells the AlgoMail gateway whom we write to, so that answers are free.' | Out-Null
    }
  }
  Write-Host 'Prepared. Now change the MX record, wait a day, and run -Stage Lock.'
  return
}

if (-not $connector) { throw "There is no inbound connector named '$Name'. Run -Stage Prepare first." }
if ($Stage -eq 'Unlock') {
  if ($PSCmdlet.ShouldProcess($Name, 'Stop refusing mail from elsewhere')) {
    Set-InboundConnector -Identity $Name -RestrictDomainsToIPAddresses $false -RestrictDomainsToCertificate $false
  }
  return
}

# Lock. Look at the MX records first: a domain that still receives elsewhere would lose mail.
foreach ($domain in (Get-AcceptedDomain | Where-Object DomainName -notlike '*.onmicrosoft.com').DomainName) {
  $mx = @()
  if (Get-Command Resolve-DnsName -ErrorAction SilentlyContinue) {
    $mx = @(Resolve-DnsName -Name $domain -Type MX -ErrorAction SilentlyContinue | Where-Object NameExchange | ForEach-Object NameExchange)
  }
  if ($mx.Count -eq 0) { Write-Warning "$domain`: could not check its MX record. Make sure that it is $GatewayHost." }
  elseif ($mx | Where-Object { $_.TrimEnd('.') -ne $GatewayHost }) { Write-Warning "$domain still has the MX $($mx -join ', '). Its mail will be refused once the connector restricts." }
}
if ($CertificateName) {
  if ($PSCmdlet.ShouldProcess($Name, "Refuse internet mail without the TLS certificate $CertificateName")) {
    Set-InboundConnector -Identity $Name -SenderDomains '*' -RequireTls $true -TlsSenderCertificateName $CertificateName -RestrictDomainsToCertificate $true -RestrictDomainsToIPAddresses $false
  }
} elseif ($PSCmdlet.ShouldProcess($Name, "Refuse internet mail that does not come from $($GatewayIP -join ', ')")) {
  Set-InboundConnector -Identity $Name -SenderDomains '*' -SenderIPAddresses $GatewayIP -RequireTls $true -RestrictDomainsToIPAddresses $true
}
Write-Host 'Locked. Test it as described in docs/MICROSOFT365.md, "Test the lock". Undo with -Stage Unlock.'
