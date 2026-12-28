// Opt-in offline interop with the separately built Google/CKD experiment.
// This process owns a disposable sandbox. The client can never select a target or method.
use super::{payment_operator, published_fixture, transact_final};
use near_sdk::Gas;
use serde_json::{json, Value};
use std::io::{BufRead, BufReader, Write};
use std::process::{Command, Stdio};

#[tokio::test]
#[ignore = "requires the local recovery lab, its prover and Chromium"]
async fn google_card_recovery() -> anyhow::Result<()> {
    let lab = std::env::var("YOUTICK_RECOVERY_LAB")?;
    let (worker, market, bridge, relay, _, _) = published_fixture().await?;
    let operator = payment_operator(&worker)?;
    let mut child = Command::new("node")
        .env_clear()
        .env("PATH", std::env::var("PATH")?)
        .arg("../../apps/web/scripts/viewer-recovery/check.mjs")
        .arg(lab)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()?;
    let mut input = child.stdin.take().unwrap();
    let mut lines = BufReader::new(child.stdout.take().unwrap()).lines();
    let mut exchange = |value: Value| -> anyhow::Result<Value> {
        writeln!(input, "{value}")?;
        input.flush()?;
        let line = lines
            .next()
            .ok_or_else(|| anyhow::anyhow!("local client stopped"))??;
        anyhow::ensure!(line.len() < 4096);
        Ok(serde_json::from_str(&line)?)
    };
    let enrollment = exchange(json!({"stage":"enroll","market":market.id()}))?;
    let issued: Value = transact_final(
        &worker,
        operator
            .call(market.id(), "issue_card_ticket")
            .gas(Gas::from_tgas(20))
            .args_json(json!({
                "ticket_public_key": enrollment["ticket_public_key"], "publication_id":"job-settle",
                "device":enrollment["device"], "payment_reference_hmac":"9".repeat(64),
                "gross_minor":"500","currency":"USD"
            })),
    )
    .await?
    .into_result()?
    .json()?;
    let id = &issued["ticket_id"];
    anyhow::ensure!(
        id.is_string() && issued["ticket_public_key"] == enrollment["ticket_public_key"]
    );
    let snapshot = async |stage: &str| -> anyhow::Result<Value> {
        let ticket: Value = market
            .view("get_ticket")
            .args_json(json!({"ticket_id":id}))
            .await?
            .json()?;
        let publication: Value = market
            .view("get_publication")
            .args_json(json!({"publication_id":"job-settle"}))
            .await?
            .json()?;
        let reserve: Value = market.view("get_storage_reserve_status").await?.json()?;
        Ok(json!({"stage":stage,"ticket":ticket,"publication":publication,"reserve":reserve}))
    };
    anyhow::ensure!(exchange(snapshot("recover").await?)? == "refresh");
    let link = exchange(snapshot("refresh").await?)?;
    anyhow::ensure!(
        link["ticket_id"] == *id
            && link["session_public_key"] != issued["devices"][0]["session_public_key"]
    );
    transact_final(
        &worker,
        relay
            .call(market.id(), "add_device")
            .gas(Gas::from_tgas(30))
            .args_json(link.clone()),
    )
    .await?
    .into_result()?;
    let linked = snapshot("linked").await?;
    anyhow::ensure!(linked["ticket"]["devices"]
        .as_array()
        .is_some_and(|list| list.len() == 2));
    anyhow::ensure!(exchange(linked)? == "watch");
    transact_final(
        &worker,
        bridge
            .call(market.id(), "mark_watched")
            .gas(Gas::from_tgas(100))
            .args_json(json!({"ticket_id":id})),
    )
    .await?
    .into_result()?;
    anyhow::ensure!(exchange(snapshot("watched").await?)? == "play");
    transact_final(
        &worker,
        operator
            .call(market.id(), "void_card_ticket")
            .gas(Gas::from_tgas(20))
            .args_json(json!({"ticket_id":id,"reason":"refund"})),
    )
    .await?
    .into_result()?;
    let voided = snapshot("voided").await?;
    anyhow::ensure!(
        voided["ticket"]["status"] == "voided" && voided["ticket"]["devices"] == json!([])
    );
    anyhow::ensure!(exchange(voided)? == "denied");
    anyhow::ensure!(child.wait()?.success());
    // The link authorization must not restore a voided ticket.
    let replay = relay
        .call(market.id(), "add_device")
        .args_json(link)
        .transact()
        .await?;
    anyhow::ensure!(
        replay.is_failure()
            && format!("{:?}", replay.failures()).contains("Ticket is not playable")
    );
    Ok(())
}
